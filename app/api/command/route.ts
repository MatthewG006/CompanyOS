import { NextResponse } from "next/server";
import { databaseAvailable, query, transaction } from "@/lib/db";
import { getDashboardData } from "@/lib/data";
import { queueTaskExecution } from "@/lib/ai/queue-task-run";
import {
  buildExplicitTaskDraft,
  buildInferredTaskDraft,
  isExplicitTaskCommand,
  isInferredWebsiteTaskCommand,
  type TaskDraft,
} from "@/lib/command-bar";
import {
  buildPlannerContext,
  decidePlan,
  latestPendingPlan,
  plannerConfigured,
  recordPlanningPlan,
  startPlannerJob,
  sweepPlanningPlans,
} from "@/lib/integrations/planner";
import { buildPlannerPayload, isPlannerEligible, planDecisionForPhrase } from "@/lib/planner";

export const dynamic = "force-dynamic";

async function logCommand(command: string, route: string, status: string, response: string) {
  if (!(await databaseAvailable())) return;
  try {
    await query(`INSERT INTO command_runs (command, route, status, response) VALUES ($1,$2,$3,$4)`, [command, route, status, response]);
  } catch {
    // Logging must never break a command.
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const command = typeof body?.command === "string" ? body.command.trim() : "";
    if (!command) return NextResponse.json({ message: "Enter a command." }, { status: 400 });

    const data = await getDashboardData();
    const lower = command.toLowerCase();
    let message = "";
    let route = "help";

    // Shared task-creation flow for both the explicit and inferred task
    // paths, including the database guard and the empty-title help response.
    const createTask = async (draft: TaskDraft | null) => {
      if (data.source !== "database") {
        message = "Task creation requires the PostgreSQL Company Brain to be available.";
        route = "task-create-unavailable";
        return;
      }
      if (!draft?.title) {
        message = "Please describe the task you want to create (e.g., 'Update Sky Mountain Graphics landing page with contact form').";
        route = "task-create-help";
        return;
      }
      if (draft.unmatchedAssignee) {
        // The command named an assignee that matches no agent name or
        // role. Creating the task anyway would orphan it — unassigned
        // tasks never run — so create nothing and say exactly why.
        // (Planner-eligible commands normally detour before this; this
        // is the fallback when planning is unavailable.)
        message = `I couldn't match "${draft.unmatchedAssignee}" to an agent or one of their roles, so no task was created — an unassigned task would never run. Name an agent (e.g., "Create task for Sales: …"), or describe the work in plain English and I'll expand it into a plan for your approval.`;
        route = "task-create-unmatched-agent";
        return;
      }
      const inserted = await query<{ id: string }>(
        `INSERT INTO tasks (project_id, agent_id, title, priority, status) VALUES ($1,$2,$3,'normal','todo') RETURNING id`,
        [draft.project?.id ?? null, draft.agent?.id ?? null, draft.title]
      );
      await query(
        `INSERT INTO events (source,event_type,title,severity,payload) VALUES ('command-center','task_created',$1,'info',$2::jsonb)`,
        [`Task created: ${draft.title}`, JSON.stringify({ task_id: inserted.rows[0].id, agent: draft.agent?.name, project: draft.project?.name })]
      );
      const assigneeId = draft.agent?.id;
      if (assigneeId) {
        await transaction(async (client) => {
          await queueTaskExecution(client, {
            projectId: draft.project?.id ?? null,
            agentId: assigneeId,
            taskId: inserted.rows[0].id,
            title: draft.title,
            priority: "normal",
            source: "owner_command",
          });
        });
      }
      message = `Created task: "${draft.title}"${draft.agent ? ` (Assigned to ${draft.agent.name})` : ""}${draft.project ? ` for ${draft.project.name}` : ""}.${draft.agent ? " It is queued for autonomous execution by the Codex CLI worker." : ""}`;
      route = "task-create";
    };

    // The planner (lib/planner.ts): for eligible commands, start a
    // planning job on the knowledge service instead of acting on the
    // bare words. The job's validated plan comes back through
    // /api/command/plan and creates NOTHING until the owner approves
    // it. Any failure — planner unconfigured, service down, context
    // unavailable — returns false and the caller falls back to the
    // exact rule-based behaviour below, so planning can only ever
    // improve a command, never break one.
    let planJobId: string | null = null;
    const tryStartPlan = async (): Promise<boolean> => {
      if (planJobId) return true;
      if (!isPlannerEligible(command, data.projects, data.agents)) return false;
      if (!plannerConfigured() || data.source !== "database") return false;
      try {
        const context = await buildPlannerContext(data.projects, data.agents);
        const jobId = await startPlannerJob(buildPlannerPayload(command, context));
        await transaction(async (client) => {
          await recordPlanningPlan(client, command, jobId);
        });
        planJobId = jobId;
        message =
          "I'm expanding that into a fully specified plan — one moment. Review it in the assistant panel: nothing is created until you approve the plan.";
        route = "plan";
        return true;
      } catch {
        return false;
      }
    };

    // Server-side planner completion: finalize any stranded
    // "planning" rows whose jobs finished after their browser poll
    // gave up, BEFORE routing — so a decision phrase in this very
    // command can act on the plan it completes. Best-effort: a sweep
    // failure must never break the command.
    if (data.source === "database" && plannerConfigured()) {
      try {
        await transaction(async (client) => {
          await sweepPlanningPlans(client, () => buildPlannerContext(data.projects, data.agents));
        });
      } catch {
        // The sweep is opportunistic; routing continues without it.
      }
    }

    // A pending plan outranks the normal routing when the owner
    // answers it with the explicit decision phrases — the same gate
    // the voice assistant applies in its panel ("yes, approve it" /
    // "yes, reject it"; a bare "yes" never decides). With no plan
    // waiting, the phrases fall through to the branches below.
    const phraseDecision = planDecisionForPhrase(command);
    if (phraseDecision && data.source === "database") {
      const outcome = await transaction(async (client) => {
        const pending = await latestPendingPlan(client);
        return pending ? decidePlan(client, pending.id, phraseDecision) : null;
      });
      if (outcome && !outcome.alreadyDecided) {
        message =
          phraseDecision === "approved"
            ? `Plan approved — created ${outcome.taskIds.length} task(s) in order: ${outcome.tasks.map((task) => `"${task.title}"`).join("; ")}. They are queued for the worker.`
            : "Plan rejected — nothing was created.";
        route = phraseDecision === "approved" ? "plan-approved" : "plan-rejected";
        await logCommand(command, route, "completed", message);
        return NextResponse.json({ message, route, source: data.source, generated_at: new Date().toISOString() });
      }
    }

    // Decision order matters (see lib/command-bar.ts):
    // 0. A plan decision phrase with a plan waiting (handled above).
    // 1. Explicit task commands first, so a "create task" command that merely
    //    mentions a project, agent, or finance topic still creates the task.
    //    Explicit website tasks detour through the planner for expansion.
    // 2. The info branches below, unchanged.
    // 3. Inferred website tasks: imperative commands about the website that
    //    are not questions or info requests — also planner-expanded.
    // 4. The help fallback, with one last planner attempt for unmatched
    //    commands that still look like work.
    if (isExplicitTaskCommand(command)) {
      // Explicit website tasks go through the planner for expansion;
      // every other explicit task keeps today's immediate creation.
      if (!(await tryStartPlan())) {
        await createTask(buildExplicitTaskDraft(command, data.projects, data.agents));
      }
    } else if (lower.includes("attention") || lower.includes("needs my attention")) {
      const warnings = data.events.filter((e) => e.severity !== "info").length;
      const unhealthy = data.system_checks.filter((check) => !["healthy", "active"].includes(check.status)).length;
      message = `Attention queue: ${data.approvals.length} owner approval(s), ${warnings} warning event(s), ${unhealthy} non-healthy system check(s), and ${data.tasks.length} open task(s).`;
      route = "attention";
    } else if (lower.includes("project")) {
      message = `CompanyOS currently tracks ${data.projects.length} projects: ${data.projects.map((p) => p.name).join(", ")}.`;
      route = "projects";
    } else if (lower.includes("agent") || lower.includes("workforce")) {
      const working = data.agents.filter((agent) => agent.status === "working");
      message = `${data.agents.length} AI roles are registered. ${working.length} are marked working: ${working.map((agent) => `${agent.name} (${agent.provider})`).join(", ") || "none"}.`;
      route = "agents";
    } else if (lower.includes("system") || lower.includes("health")) {
      const bad = data.system_checks.filter((check) => !["healthy", "active"].includes(check.status));
      message = bad.length ? `${bad.length} system check(s) need attention: ${bad.map((check) => `${check.system_name} (${check.status})`).join(", ")}.` : "All recorded system checks are healthy or active.";
      route = "health";
    } else if (lower.includes("finance") || lower.includes("revenue")) {
      const dollars = (value: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value / 100);
      message = `Month-to-date: revenue ${dollars(data.finance.revenue_cents)}, expenses ${dollars(data.finance.expenses_cents)}, AI cost ${dollars(data.finance.ai_cost_cents)}, operating result ${dollars(data.finance.profit_cents)}.`;
      route = "finance";
    } else if (lower.includes("email") || lower.includes("mail")) {
      const records = data.external_records.filter((item) => item.record_type === "email");
      message = records.length ? `CompanyOS has ${records.length} synchronized email record(s) in the dashboard cache. The most recent is: ${records[0].title}.` : "No synchronized Gmail records are stored yet. Connect Google locally, then run Gmail sync.";
      route = "email";
    } else if (lower.includes("calendar") || lower.includes("schedule") || lower.includes("meeting")) {
      const records = data.external_records.filter((item) => item.record_type === "calendar_event");
      message = records.length ? `CompanyOS has ${records.length} synchronized calendar event(s). The next stored event is: ${records[0].title}.` : "No synchronized Calendar records are stored yet. Connect Google locally, then run Calendar sync.";
      route = "calendar";
    } else if (lower.includes("github") || lower.includes("repository") || lower.includes("pull request")) {
      const records = data.external_records.filter((item) => item.provider === "github");
      message = records.length ? `CompanyOS has ${records.length} synchronized GitHub record(s), including ${records.filter((item) => item.record_type === "repository").length} repositories.` : "No GitHub records are stored yet. Configure GITHUB_TOKEN and run GitHub sync.";
      route = "github";
    } else if (lower.includes("sync")) {
      message = "Use Operations → Integration control to run configured collectors. Background sync will be connected to n8n in the next workflow milestone.";
      route = "sync";
    } else if (lower.includes("integration")) {
      message = `Integration registry: ${data.integrations.map((item) => `${item.name}=${item.status}`).join(" · ")}.`;
      route = "integrations";
    } else if (isInferredWebsiteTaskCommand(command)) {
      if (!(await tryStartPlan())) {
        await createTask(buildInferredTaskDraft(command, data.projects, data.agents));
      }
    } else if (!(await tryStartPlan())) {
      // Nothing matched and the command does not look like work the
      // planner could expand (or the planner is unavailable): the
      // help fallback, unchanged.
      message = "Try: Show me everything that needs my attention · List projects · Show AI workforce · Check system health · Show finance · Create task: <title> · Create task for Engineer: <title> · Show integrations.";
    }

    await logCommand(command, route, "completed", message);
    return NextResponse.json({
      message,
      route,
      source: data.source,
      generated_at: new Date().toISOString(),
      ...(planJobId ? { jobId: planJobId } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid command request.";
    return NextResponse.json({ message }, { status: 400 });
  }
}
