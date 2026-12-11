import { NextResponse } from "next/server";
import { apiError, apiErrorFrom, databaseUnavailable } from "@/lib/api-errors";
import { databaseAvailable, query, transaction } from "@/lib/db";
import { queueTaskExecution } from "@/lib/ai/queue-task-run";
import { processNextOutboundEmail } from "@/lib/workflows/outbound-email";
import { dispatchDueSalesFollowups } from "@/lib/workflows/sales-followups";
import { syncGmailIfStale } from "@/lib/integrations/sync";
import { dispatchDueSocialPosts } from "@/lib/integrations/meta";
import { dispatchDuePinterestPins } from "@/lib/integrations/pinterest";
import {
  bodyScheduleSecret,
  nextRunAfter,
  parseScheduleCadence,
  planScheduleFire,
  queryScheduleSecret,
  SCHEDULE_SECRET_HEADER,
  tickAuthStatus,
  type ScheduleCadence,
} from "@/lib/schedules";

export const dynamic = "force-dynamic";

type ScheduleRow = {
  id: string;
  project_id: string | null;
  agent_id: string;
  title: string;
  instructions: string | null;
  priority: string;
  days_of_week: unknown;
  time_of_day: string;
  timezone: string;
  enabled: boolean;
  next_run_at: Date | null;
};

const PRIORITIES = ["low", "normal", "high", "critical"] as const;
type Priority = (typeof PRIORITIES)[number];

function asPriority(value: string): Priority {
  return (PRIORITIES as readonly string[]).includes(value) ? (value as Priority) : "normal";
}

type TickOutcome = {
  schedule_id: string;
  action: "initialized" | "created" | "skipped_open_task";
  task_id?: string;
  next_run_at: string;
};

/**
 * Process one schedule inside its own transaction: re-read the row under
 * a lock (a second tick may have raced this one), decide fire / skip /
 * initialize from the pure planner, and on a fire create the task through
 * the same inserts + queueTaskExecution the CommandBar path uses, so the
 * run inherits worker execution, retries and approval proposals. The
 * cadence always advances from *now*, never from the stale next_run_at,
 * so a long outage produces one task, not a catch-up storm.
 */
async function processSchedule(scheduleId: string, now: Date): Promise<TickOutcome | null> {
  return transaction(async (client) => {
    const result = await client.query<ScheduleRow>(
      `SELECT id,project_id,agent_id,title,instructions,priority,days_of_week,time_of_day,timezone,enabled,next_run_at
       FROM task_schedules WHERE id=$1 FOR UPDATE`,
      [scheduleId],
    );
    const schedule = result.rows[0];
    if (!schedule) return null;

    const parsed = parseScheduleCadence(schedule);
    if (!parsed.ok) {
      await client.query(
        `INSERT INTO events (project_id,source,event_type,title,severity,payload)
         VALUES ($1,'scheduler','schedule_invalid',$2,'warning',$3::jsonb)`,
        [schedule.project_id, `Schedule has an invalid cadence: ${schedule.title}`, JSON.stringify({ schedule_id: schedule.id, error: parsed.error })],
      );
      return null;
    }
    const cadence: ScheduleCadence = parsed.cadence;
    const nextRun = nextRunAfter(cadence, now);

    const openTask = await client.query<{ id: string }>(
      `SELECT id FROM tasks WHERE schedule_id=$1 AND status IN ('todo','in_progress') ORDER BY created_at ASC LIMIT 1`,
      [schedule.id],
    );
    const action = planScheduleFire(schedule, Boolean(openTask.rows[0]), now);

    if (action === "not_due") return null;

    if (action === "initialize") {
      await client.query(`UPDATE task_schedules SET next_run_at=$2,updated_at=NOW() WHERE id=$1`, [schedule.id, nextRun]);
      return { schedule_id: schedule.id, action: "initialized", next_run_at: nextRun.toISOString() };
    }

    if (action === "skip_open_task") {
      await client.query(`UPDATE task_schedules SET next_run_at=$2,updated_at=NOW() WHERE id=$1`, [schedule.id, nextRun]);
      await client.query(
        `INSERT INTO events (project_id,source,event_type,title,severity,payload)
         VALUES ($1,'scheduler','schedule_skipped',$2,'info',$3::jsonb)`,
        [
          schedule.project_id,
          `Schedule skipped (previous task still open): ${schedule.title}`,
          JSON.stringify({ schedule_id: schedule.id, open_task_id: openTask.rows[0].id, next_run_at: nextRun.toISOString() }),
        ],
      );
      return { schedule_id: schedule.id, action: "skipped_open_task", task_id: openTask.rows[0].id, next_run_at: nextRun.toISOString() };
    }

    // action === "fire": the CommandBar task-creation path, verbatim in
    // shape — a tasks row, a task_created event, and a queued execution.
    const priority = asPriority(schedule.priority);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO tasks (project_id, agent_id, title, priority, status, schedule_id) VALUES ($1,$2,$3,$4,'todo',$5) RETURNING id`,
      [schedule.project_id, schedule.agent_id, schedule.title, priority, schedule.id],
    );
    const taskId = inserted.rows[0].id;
    await client.query(
      `INSERT INTO events (project_id,source,event_type,title,severity,payload) VALUES ($1,'scheduler','task_created',$2,'info',$3::jsonb)`,
      [
        schedule.project_id,
        `Task created: ${schedule.title}`,
        JSON.stringify({ task_id: taskId, schedule_id: schedule.id, source: "schedule" }),
      ],
    );
    await queueTaskExecution(client, {
      projectId: schedule.project_id,
      agentId: schedule.agent_id,
      taskId,
      title: schedule.title,
      priority,
      source: "schedule",
      instructions: schedule.instructions,
      inputExtras: { schedule_id: schedule.id },
    });
    await client.query(
      `UPDATE task_schedules SET last_run_at=NOW(),next_run_at=$2,updated_at=NOW() WHERE id=$1`,
      [schedule.id, nextRun],
    );
    return { schedule_id: schedule.id, action: "created", task_id: taskId, next_run_at: nextRun.toISOString() };
  });
}

/**
 * Scheduler tick: turn due agent schedules into tasks.
 *
 * Guarded by the SCHEDULE_TICK_SECRET shared secret — in the
 * x-schedule-secret header, as a `secret` field in the JSON body, or as
 * a `key` query parameter (the same three transports as the lead
 * intake). The proxy allowlists this path for that reason; the secret
 * check below is the authentication. In production the agent worker
 * calls this on its maintenance cadence (see scripts/agent-worker.mjs);
 * a plain cron `curl` works too. Schedules only create tasks — every
 * resulting proposal still needs owner approval, exactly as today.
 *
 * The tick also carries the HTTP worker route's ancillary jobs —
 * outbound email dispatch and due sales follow-ups — because the
 * database worker never calls that route, so without this they would
 * never run in production. Each dispatch is isolated behind its own
 * try/catch: a failure there is reported in the response and must
 * never fail the tick or block schedule processing.
 *
 * The tick also keeps Gmail fresh (throttled inside syncGmailIfStale):
 * the sync is what notices a lead's reply, flags it for the owner and
 * cancels that lead's pending follow-up. It runs BEFORE the follow-up
 * sweep below, so a reply that arrived since the last tick stops its
 * own follow-up in the same tick.
 *
 * The tick also publishes due social posts (dispatchDueSocialPosts):
 * content items Marketing scheduled whose time has come are posted to
 * the Sky Mountain Graphics Facebook Page and Instagram. Per-item
 * failures stay scheduled, are flagged for the owner, and retry on a
 * later tick; per-channel event keys keep a retry from double-posting.
 *
 * Pinterest (dispatchDuePinterestPins) rides the same tick as its own
 * isolated ancillary: due items for a business with a connected
 * Pinterest account also publish as Pins. It runs independently of
 * the Meta dispatch — a Pinterest failure never blocks Facebook or
 * Instagram, and its retry window covers items Meta already flipped
 * to 'published'.
 */
export async function POST(request: Request) {
  let body: unknown = null;
  try {
    body = await request.json();
  } catch {
    // A body is optional; header and query transports need none.
  }
  const providedSecret =
    request.headers.get(SCHEDULE_SECRET_HEADER) ?? bodyScheduleSecret(body) ?? queryScheduleSecret(request.url);
  const auth = tickAuthStatus(providedSecret, process.env.SCHEDULE_TICK_SECRET);
  if (auth === "unconfigured") return apiError("Schedule tick is not configured.", 503);
  if (auth === "unauthorized") return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  if (!(await databaseAvailable())) return databaseUnavailable();

  try {
    const now = new Date();
    const due = await query<{ id: string }>(
      `SELECT id FROM task_schedules
       WHERE enabled AND (next_run_at IS NULL OR next_run_at <= $1)
       ORDER BY next_run_at ASC NULLS FIRST`,
      [now],
    );
    const outcomes: TickOutcome[] = [];
    for (const row of due.rows) {
      const outcome = await processSchedule(row.id, now);
      if (outcome) outcomes.push(outcome);
    }
    // Ancillary dispatch, bounded per tick so one backlog cannot hold
    // the tick open: a throttled Gmail sync, up to three queued outbound
    // emails, then one follow-up sweep. Failures are collected, never
    // thrown.
    let gmailSyncSeen: number | undefined;
    let gmailSyncError: string | undefined;
    try {
      const synced = await syncGmailIfStale();
      if (synced) gmailSyncSeen = synced.seen;
    } catch (error) {
      gmailSyncError = error instanceof Error ? error.message.slice(0, 300) : "Gmail sync failed.";
    }
    let outboundProcessed = 0;
    let outboundError: string | undefined;
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const processed = await processNextOutboundEmail();
        if (!processed) break;
        outboundProcessed += 1;
      }
    } catch (error) {
      outboundError = error instanceof Error ? error.message.slice(0, 300) : "Outbound email dispatch failed.";
    }
    let salesFollowupsCreated = 0;
    let followupsError: string | undefined;
    try {
      salesFollowupsCreated = await dispatchDueSalesFollowups();
    } catch (error) {
      followupsError = error instanceof Error ? error.message.slice(0, 300) : "Sales follow-up dispatch failed.";
    }
    let socialPublished = 0;
    let socialError: string | undefined;
    try {
      const social = await dispatchDueSocialPosts();
      socialPublished = social.published;
    } catch (error) {
      socialError = error instanceof Error ? error.message.slice(0, 300) : "Social post dispatch failed.";
    }
    let pinterestPublished = 0;
    let pinterestConfigured = false;
    let pinterestAttempted = 0;
    let pinterestError: string | undefined;
    try {
      const pinterest = await dispatchDuePinterestPins();
      pinterestPublished = pinterest.published;
      pinterestConfigured = pinterest.configured;
      pinterestAttempted = pinterest.attempted;
    } catch (error) {
      pinterestError = error instanceof Error ? error.message.slice(0, 300) : "Pinterest dispatch failed.";
    }
    return NextResponse.json({
      ok: true,
      processed: outcomes.length,
      outcomes,
      outbound_processed: outboundProcessed,
      sales_followups_created: salesFollowupsCreated,
      social_published: socialPublished,
      pinterest_published: pinterestPublished,
      pinterest_configured: pinterestConfigured,
      pinterest_attempted: pinterestAttempted,
      ...(gmailSyncSeen !== undefined ? { gmail_sync_seen: gmailSyncSeen } : {}),
      ...(gmailSyncError ? { gmail_sync_error: gmailSyncError } : {}),
      ...(outboundError ? { outbound_error: outboundError } : {}),
      ...(followupsError ? { followups_error: followupsError } : {}),
      ...(socialError ? { social_error: socialError } : {}),
      ...(pinterestError ? { pinterest_error: pinterestError } : {}),
    });
  } catch (error) {
    return apiErrorFrom(error, "Could not process due schedules.", 500);
  }
}
