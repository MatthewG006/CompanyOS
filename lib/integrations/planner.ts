// Command planner: the service half.
//
// Planning runs on the knowledge service's LLM (Llama on the RAG host)
// through the same background-job pattern as Ask CompanyOS and the
// Mechanic: POST /plan/jobs starts a job, GET /plan/jobs/{id} polls
// it. The service returns the model's raw plan JSON; the strict
// validation and deterministic WordPress expansion live in
// lib/planner.ts and run here in CompanyOS before anything is stored
// or shown — model output crosses a trust boundary and is never
// acted on raw.
//
// A validated plan is stored as a pending `command_plans` row and
// creates NOTHING. Only an owner decision (the explicit approval
// phrases, via POST /api/command/plan or the command route itself)
// turns it into tasks, through the same inserts + queueTaskExecution
// the CommandBar uses — so planned tasks execute, retry and propose
// approvals exactly like hand-typed ones.
//
// Server-side only: the service token must never reach the browser,
// and it is never logged.
import type { PoolClient } from "pg";
import { query } from "@/lib/db";
import { queueTaskExecution } from "@/lib/ai/queue-task-run";
import { ragConfigured } from "@/lib/integrations/rag";
import { listWordPressPageIndex } from "@/lib/integrations/wordpress";
import { validatePlan, type PlannerAgent, type PlannerContext, type PlannerPage, type ValidatedPlanTask } from "@/lib/planner";

export { ragConfigured as plannerConfigured };

const JOB_REQUEST_TIMEOUT_MS = 30_000;
// The WordPress host can take 5-10 s to answer cold; the page index is
// planner context, not a hard dependency — a slow site degrades the
// plan (no page resolution) instead of stalling the command.
const PAGE_INDEX_TIMEOUT_MS = 8_000;

export type PlannerJobStatus =
  | { status: "queued" | "running" }
  | { status: "done"; plan: unknown }
  | { status: "error"; error: string };

function plannerBaseAndToken(): { base: string; token: string } {
  const base = (process.env.RAG_API_URL ?? "").trim().replace(/\/+$/, "");
  const token = (process.env.RAG_SERVICE_TOKEN ?? "").trim();
  if (!base || !token) throw new Error("Planner service is not configured.");
  return { base, token };
}

export async function startPlannerJob(payload: unknown): Promise<string> {
  const { base, token } = plannerBaseAndToken();
  const response = await fetch(`${base}/plan/jobs`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    cache: "no-store",
    signal: AbortSignal.timeout(JOB_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Planner service answered ${response.status}.`);
  const data = (await response.json()) as { job_id?: unknown };
  if (typeof data.job_id !== "string" || !data.job_id) {
    throw new Error("Planner service did not return a job id.");
  }
  return data.job_id;
}

export async function getPlannerJob(jobId: string): Promise<PlannerJobStatus> {
  const { base, token } = plannerBaseAndToken();
  const response = await fetch(`${base}/plan/jobs/${encodeURIComponent(jobId)}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: AbortSignal.timeout(JOB_REQUEST_TIMEOUT_MS),
  });
  if (response.status === 404) {
    return { status: "error", error: "That planning request expired before it finished — say the command again." };
  }
  if (!response.ok) throw new Error(`Planner service answered ${response.status}.`);
  const data = (await response.json()) as { status?: unknown; plan?: unknown };
  if (data.status === "done") {
    return { status: "done", plan: data.plan ?? null };
  }
  if (data.status === "error") {
    return { status: "error", error: "The planner could not complete that plan." };
  }
  return { status: data.status === "running" ? "running" : "queued" };
}

/**
 * Assemble the context a plan is built and validated against: the
 * dashboard's projects, the agents WITH their standing playbooks (the
 * dashboard slice does not carry them), and the WordPress page index.
 * Every source degrades independently — a missing index just means
 * pages cannot be resolved this time.
 */
export async function buildPlannerContext(
  projects: PlannerContext["projects"],
  fallbackAgents: Array<{ id: string; name: string }>,
): Promise<PlannerContext> {
  let agents: PlannerAgent[] = fallbackAgents.map((agent) => ({ ...agent, role: null, playbook: null }));
  try {
    const rows = await query<PlannerAgent>("SELECT id,name,role,playbook FROM agents ORDER BY name");
    if (rows.rows.length) agents = rows.rows;
  } catch {
    // The dashboard's agent list is enough to validate against.
  }
  let pages: PlannerPage[] = [];
  try {
    const index = await Promise.race([
      listWordPressPageIndex(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), PAGE_INDEX_TIMEOUT_MS)),
    ]);
    if (index) {
      pages = index.map((page) => ({ id: page.id, slug: page.slug, title: page.title, status: page.status, template: page.template }));
    }
  } catch {
    // WordPress being unreachable must not sink the plan.
  }
  return { projects, agents, pages };
}

// ---------------------------------------------------------------------------
// Pending plans (command_plans). A plan row starts as "planning" when
// the job starts, becomes "pending" once the validated plan is stored,
// and ends "approved" / "rejected" on the owner's decision (or
// "superseded" when a newer plan replaces it, "invalid" when the
// model's output failed validation).
// ---------------------------------------------------------------------------

export type CommandPlanRow = {
  id: string;
  command: string;
  job_id: string | null;
  plan: { tasks: ValidatedPlanTask[] } | null;
  status: string;
  created_task_ids: string[];
};

type CommandPlanDbRow = Omit<CommandPlanRow, "plan" | "created_task_ids"> & {
  plan: unknown;
  created_task_ids: unknown;
};

function asPlanRow(row: CommandPlanDbRow): CommandPlanRow {
  const plan =
    row.plan && typeof row.plan === "object" && Array.isArray((row.plan as { tasks?: unknown }).tasks)
      ? (row.plan as { tasks: ValidatedPlanTask[] })
      : null;
  return {
    ...row,
    plan,
    created_task_ids: Array.isArray(row.created_task_ids)
      ? row.created_task_ids.filter((id): id is string => typeof id === "string")
      : [],
  };
}

const PLAN_COLUMNS = "id,command,job_id,plan,status,created_task_ids";

/** Record a started planner job so its poll can recover the owner's
 *  original words (page resolution reads them) and audit the flow. */
export async function recordPlanningPlan(client: PoolClient, command: string, jobId: string): Promise<string> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO command_plans (command, job_id, status) VALUES ($1,$2,'planning') RETURNING id`,
    [command, jobId],
  );
  return inserted.rows[0].id;
}

export async function findPlanByJobId(client: PoolClient, jobId: string): Promise<CommandPlanRow | null> {
  const result = await client.query<CommandPlanDbRow>(
    `SELECT ${PLAN_COLUMNS} FROM command_plans WHERE job_id=$1 ORDER BY created_at DESC LIMIT 1`,
    [jobId],
  );
  return result.rows[0] ? asPlanRow(result.rows[0]) : null;
}

export async function findPlanById(client: PoolClient, planId: string): Promise<CommandPlanRow | null> {
  const result = await client.query<CommandPlanDbRow>(`SELECT ${PLAN_COLUMNS} FROM command_plans WHERE id=$1`, [planId]);
  return result.rows[0] ? asPlanRow(result.rows[0]) : null;
}

/** The one plan currently awaiting the owner's decision, if any. */
export async function latestPendingPlan(client: PoolClient): Promise<CommandPlanRow | null> {
  const result = await client.query<CommandPlanDbRow>(
    `SELECT ${PLAN_COLUMNS} FROM command_plans WHERE status='pending' ORDER BY created_at DESC LIMIT 1`,
  );
  return result.rows[0] ? asPlanRow(result.rows[0]) : null;
}

/**
 * Store a validated plan on its job's row and mark it pending,
 * superseding any older plan still awaiting a decision (the owner
 * can only be reviewing one plan at a time). Guarded on the row
 * still being "planning": a racing second poll finds the stored plan
 * instead of storing twice. Returns the row as stored.
 */
export async function storeValidatedPlan(
  client: PoolClient,
  row: CommandPlanRow,
  tasks: ValidatedPlanTask[],
): Promise<CommandPlanRow> {
  const updated = await client.query<CommandPlanDbRow>(
    `UPDATE command_plans SET plan=$2::jsonb, status='pending' WHERE id=$1 AND status='planning' RETURNING ${PLAN_COLUMNS}`,
    [row.id, JSON.stringify({ tasks })],
  );
  if (!updated.rows[0]) {
    const current = await findPlanById(client, row.id);
    if (current) return current;
    throw new Error("The plan row disappeared while it was being stored.");
  }
  await client.query(
    `UPDATE command_plans SET status='superseded' WHERE status='pending' AND id<>$1`,
    [row.id],
  );
  await client.query(
    `INSERT INTO events (source,event_type,title,severity,payload)
     VALUES ('command-planner','plan_pending',$1,'info',$2::jsonb)`,
    [`Plan awaiting approval: ${row.command}`, JSON.stringify({ plan_id: row.id, tasks: tasks.length })],
  );
  return asPlanRow(updated.rows[0]);
}

/** Mark a plan whose model output failed validation, so the audit
 *  trail shows the attempt and the poll can report it once. */
export async function markPlanInvalid(client: PoolClient, row: CommandPlanRow): Promise<void> {
  await client.query(`UPDATE command_plans SET status='invalid' WHERE id=$1 AND status='planning'`, [row.id]);
}

// ---------------------------------------------------------------------------
// Server-side planner completion (the sweep).
//
// A plan used to be finalized only when the browser panel's poll of
// GET /api/command/plan?jobId=… happened to observe the finished job.
// The panel stops polling before slow Llama generations complete, so
// finished plans expired from the service's in-memory job store
// (~15 min) with their rows stranded in "planning" and the owner told
// "did not answer" — diagnosed live 2026-12-01, when a Sales plan had
// to be recovered by hand. The sweep finalizes stranded rows from the
// server side: it runs on the plan pickup path and on every command,
// so the next interaction completes any plan whose job is done. The
// validation context is loaded lazily — only when a job actually
// finished — so a sweep with nothing to finalize costs one SELECT.
// ---------------------------------------------------------------------------

/** Rows finalized per sweep: enough to drain a backlog over a few
 * interactions without ever making one request wait on many jobs. */
const PLANNING_SWEEP_LIMIT = 3;

export async function sweepPlanningPlans(
  client: PoolClient,
  loadContext: () => Promise<PlannerContext>,
  fetchJob: (jobId: string) => Promise<PlannerJobStatus> = getPlannerJob,
): Promise<number> {
  const result = await client.query<CommandPlanDbRow>(
    `SELECT ${PLAN_COLUMNS} FROM command_plans WHERE status='planning' AND job_id IS NOT NULL ORDER BY created_at ASC LIMIT ${PLANNING_SWEEP_LIMIT}`,
  );
  let context: PlannerContext | null = null;
  let finalized = 0;
  for (const dbRow of result.rows) {
    const row = asPlanRow(dbRow);
    if (!row.job_id) continue;
    let job: PlannerJobStatus;
    try {
      job = await fetchJob(row.job_id);
    } catch {
      // The service being unreachable strands nothing new: the row
      // stays "planning" for the next sweep.
      continue;
    }
    if (job.status === "queued" || job.status === "running") continue;
    if (job.status === "error") {
      // Includes jobs that expired from the service's store: the plan
      // can never complete, so close the row out instead of stranding
      // it in "planning" forever.
      await markPlanInvalid(client, row);
      finalized += 1;
      continue;
    }
    if (job.status === "done") {
      context ??= await loadContext();
      const validation = validatePlan(job.plan, context, row.command);
      if (!validation.ok) {
        await markPlanInvalid(client, row);
        finalized += 1;
        continue;
      }
      await storeValidatedPlan(client, row, validation.tasks);
      finalized += 1;
    }
  }
  return finalized;
}

export type PlanDecisionOutcome = {
  status: string;
  alreadyDecided: boolean;
  tasks: ValidatedPlanTask[];
  taskIds: string[];
};

/**
 * Create a plan's tasks in plan order — the CommandBar creation path
 * verbatim in shape: a tasks row, a task_created event, and a queued
 * execution whose prompt carries the expanded instructions. Only ever
 * called from decidePlan, on an owner approval.
 */
async function createPlanTasks(client: PoolClient, planRow: CommandPlanRow, tasks: ValidatedPlanTask[]): Promise<string[]> {
  const taskIds: string[] = [];
  for (const task of tasks) {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO tasks (project_id, agent_id, title, priority, status) VALUES ($1,$2,$3,'normal','todo') RETURNING id`,
      [task.projectId, task.agentId, task.title],
    );
    const taskId = inserted.rows[0].id;
    taskIds.push(taskId);
    await client.query(
      `INSERT INTO events (project_id,source,event_type,title,severity,payload) VALUES ($1,'command-planner','task_created',$2,'info',$3::jsonb)`,
      [
        task.projectId,
        `Task created: ${task.title}`,
        JSON.stringify({ task_id: taskId, plan_id: planRow.id, agent: task.agentName, project: task.projectName }),
      ],
    );
    await queueTaskExecution(client, {
      projectId: task.projectId,
      agentId: task.agentId,
      taskId,
      title: task.title,
      priority: "normal",
      source: "owner_plan",
      instructions: task.instructions,
      instructionsHeading: "Expanded instructions for this task (written by the assistant planner and approved by the owner):",
      inputExtras: { plan_id: planRow.id },
    });
  }
  return taskIds;
}

/**
 * Record the owner's decision on a pending plan. Approving creates
 * the tasks (in order) and stores their ids on the plan row;
 * rejecting creates nothing. Deciding an already-decided plan is a
 * no-op that reports its stored state, so a repeated confirmation
 * can never create the tasks twice.
 */
export async function decidePlan(
  client: PoolClient,
  planId: string,
  decision: "approved" | "rejected",
): Promise<PlanDecisionOutcome | null> {
  const result = await client.query<CommandPlanDbRow>(
    `SELECT ${PLAN_COLUMNS} FROM command_plans WHERE id=$1 FOR UPDATE`,
    [planId],
  );
  const row = result.rows[0] ? asPlanRow(result.rows[0]) : null;
  if (!row) return null;
  const tasks = row.plan?.tasks ?? [];
  if (row.status !== "pending") {
    return { status: row.status, alreadyDecided: true, tasks, taskIds: row.created_task_ids };
  }
  const taskIds = decision === "approved" ? await createPlanTasks(client, row, tasks) : [];
  await client.query(
    `UPDATE command_plans SET status=$2, created_task_ids=$3::jsonb, decided_at=NOW() WHERE id=$1`,
    [row.id, decision, JSON.stringify(taskIds)],
  );
  await client.query(
    `INSERT INTO events (source,event_type,title,severity,payload)
     VALUES ('command-planner',$1,$2,'info',$3::jsonb)`,
    [
      decision === "approved" ? "plan_approved" : "plan_rejected",
      decision === "approved" ? `Plan approved: ${row.command}` : `Plan rejected: ${row.command}`,
      JSON.stringify({ plan_id: row.id, task_ids: taskIds }),
    ],
  );
  return { status: decision, alreadyDecided: false, tasks, taskIds };
}
