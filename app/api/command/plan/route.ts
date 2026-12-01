import { NextResponse } from "next/server";
import { transaction } from "@/lib/db";
import { getDashboardData } from "@/lib/data";
import {
  buildPlannerContext,
  decidePlan,
  findPlanByJobId,
  getPlannerJob,
  latestPendingPlan,
  markPlanInvalid,
  plannerConfigured,
  recordPlanningPlan,
  storeValidatedPlan,
  sweepPlanningPlans,
  type CommandPlanRow,
} from "@/lib/integrations/planner";
import { formatPlanMessage, validatePlan } from "@/lib/planner";

export const dynamic = "force-dynamic";
// Plans run as background jobs on the knowledge service, so every
// request here is short: GET polls a job (and stores the validated
// plan when it lands), POST records the owner's decision. No request
// waits on a CPU generation.
export const maxDuration = 60;

function authorized(request: Request) {
  if (process.env.NODE_ENV === "production" && request.headers.get("x-companyos-owner-authenticated") === "true") return true;
  const expected = process.env.COMPANYOS_ADMIN_TOKEN;
  if (!expected) return process.env.NODE_ENV !== "production";
  return request.headers.get("authorization") === `Bearer ${expected}` || request.headers.get("x-companyos-admin-token") === expected;
}

function denied() {
  return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
}

function notConfigured() {
  return NextResponse.json(
    { error: "The command planner is not configured yet. Set RAG_API_URL and RAG_SERVICE_TOKEN." },
    { status: 503 },
  );
}

const UPSTREAM_ERROR = "The planner service did not answer. It may be offline or busy — try again in a moment.";

function planDoneResponse(row: CommandPlanRow) {
  const tasks = row.plan?.tasks ?? [];
  return NextResponse.json({
    status: "done",
    planId: row.id,
    plan: tasks,
    command: row.command,
    message: formatPlanMessage(row.command, tasks),
  });
}

export async function GET(request: Request) {
  if (!authorized(request)) return denied();

  const params = new URL(request.url).searchParams;
  const jobId = params.get("jobId")?.trim() ?? "";

  // No job id: the panel is picking up the plan that is already
  // waiting for a decision (e.g. one started from the CommandBar).
  if (!jobId) {
    // Server-side completion first: a plan whose own poll was
    // abandoned may have finished since — finalize stranded rows so
    // the pickup below can present it. Best-effort: a sweep failure
    // must never break the pickup.
    if (plannerConfigured()) {
      try {
        const data = await getDashboardData();
        if (data.source === "database") {
          await transaction(async (client) => {
            await sweepPlanningPlans(client, () => buildPlannerContext(data.projects, data.agents));
          });
        }
      } catch {
        // The sweep is opportunistic; the pickup continues without it.
      }
    }
    const pending = await transaction(async (client) => latestPendingPlan(client));
    if (!pending) return NextResponse.json({ status: "none" });
    return NextResponse.json({
      status: "pending_plan",
      planId: pending.id,
      plan: pending.plan?.tasks ?? [],
      command: pending.command,
      message: formatPlanMessage(pending.command, pending.plan?.tasks ?? []),
    });
  }

  if (!plannerConfigured()) return notConfigured();

  try {
    // A plan row already validated for this job: report it as stored
    // (idempotent polls never re-validate or re-store).
    const existing = await transaction(async (client) => findPlanByJobId(client, jobId));
    if (existing && existing.status === "pending") return planDoneResponse(existing);
    if (existing && existing.status === "invalid") return NextResponse.json({ status: "invalid" });
    if (existing && (existing.status === "approved" || existing.status === "rejected")) {
      return NextResponse.json({ status: "decided", decision: existing.status, planId: existing.id });
    }

    const job = await getPlannerJob(jobId);
    if (job.status !== "done") {
      if (job.status === "error") {
        return NextResponse.json({ error: job.error }, { status: 502 });
      }
      return NextResponse.json({ status: "pending" });
    }

    // The job finished: validate the model's plan strictly against
    // live context (agents, projects, the WordPress page index) and
    // store it as the pending plan. An invalid plan stores nothing
    // the owner could approve — the caller falls back to the plain
    // rule-based behaviour, exactly as if the planner did not exist.
    const data = await getDashboardData();
    const context = await buildPlannerContext(data.projects, data.agents);
    const outcome = await transaction(async (client) => {
      let row = existing ?? (await findPlanByJobId(client, jobId));
      if (!row) {
        const id = await recordPlanningPlan(client, "", jobId);
        row = await findPlanByJobId(client, jobId);
        if (!row) throw new Error(`Plan row ${id} could not be read back.`);
      }
      if (row.status === "pending" && row.plan) return { kind: "stored" as const, row };
      const validation = validatePlan(job.plan, context, row.command);
      if (!validation.ok) {
        await markPlanInvalid(client, row);
        return { kind: "invalid" as const, row };
      }
      const stored = await storeValidatedPlan(client, row, validation.tasks);
      return { kind: "stored" as const, row: stored };
    });
    if (outcome.kind === "invalid") return NextResponse.json({ status: "invalid" });
    return planDoneResponse(outcome.row);
  } catch {
    return NextResponse.json({ error: UPSTREAM_ERROR }, { status: 502 });
  }
}

export async function POST(request: Request) {
  if (!authorized(request)) return denied();

  let planId = "";
  let decision: unknown = null;
  try {
    const body = await request.json();
    planId = typeof body?.planId === "string" ? body.planId.trim() : "";
    decision = body?.decision;
  } catch {
    return NextResponse.json({ error: "Invalid plan decision." }, { status: 400 });
  }
  if (!planId) return NextResponse.json({ error: "Missing plan id." }, { status: 400 });
  if (decision !== "approved" && decision !== "rejected") {
    return NextResponse.json({ error: 'Decision must be "approved" or "rejected".' }, { status: 400 });
  }

  const outcome = await transaction(async (client) => decidePlan(client, planId, decision));
  if (!outcome) return NextResponse.json({ error: "Plan not found." }, { status: 404 });

  if (outcome.alreadyDecided) {
    return NextResponse.json({
      status: "decided",
      decision: outcome.status,
      message: `That plan was already ${outcome.status}; nothing changed.`,
      taskIds: outcome.taskIds,
    });
  }
  const message =
    decision === "approved"
      ? `Plan approved — created ${outcome.taskIds.length} task${outcome.taskIds.length === 1 ? "" : "s"} in order: ${outcome.tasks
          .map((task) => `"${task.title}"`)
          .join("; ")}. They are queued for the worker.`
      : "Plan rejected — nothing was created.";
  return NextResponse.json({ status: "decided", decision, message, taskIds: outcome.taskIds });
}
