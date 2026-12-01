import type { PoolClient } from "pg";

// Surfacing for agent proposals that recordAgentProposals cannot turn
// into approvals. Proposals used to vanish silently whenever the run's
// task had no project (the recorder's early return): the owner saw no
// approval, no warning, and the task sat in todo — diagnosed live
// 2026-12-01, when the Sales agent's create_task proposal for the
// prospecting workflow disappeared exactly this way. A dropped
// proposal is work the owner never got to decide on, so it lands on
// the attention queue with the reason and the proposal list instead.

export type ProposalDropRun = {
  agent_id: string | null;
  agent_name: string | null;
  project_id: string | null;
  task_title: string | null;
  allowed_actions: unknown;
};

export type ProposalDropItem = { type?: unknown; title?: unknown };

/** Why the recorder could not record this run's proposals. Mirrors the
 * early-return conditions in recordAgentProposals, in check order. */
export function droppedProposalsReason(run: ProposalDropRun | null | undefined): string {
  if (!run) return "the run record could not be found";
  if (!run.agent_id) return "the run has no agent";
  if (!run.project_id)
    return "the run's task has no project (Company-wide), and approvals require a project";
  return "the agent's allowed actions are not configured as a list";
}

export function describeDroppedProposals(
  run: ProposalDropRun | null | undefined,
  proposals: ProposalDropItem[],
  runId: string,
): { title: string; description: string } {
  const taskTitle = run?.task_title ?? "assigned task";
  const title = `Agent proposals dropped: ${taskTitle}`.slice(0, 200);
  const lines = proposals.map((proposal, index) => {
    const type = typeof proposal?.type === "string" && proposal.type ? proposal.type : "unknown";
    const label =
      typeof proposal?.title === "string" && proposal.title ? proposal.title : "(untitled)";
    return `${index + 1}. ${type}: ${label}`;
  });
  const description = [
    `${run?.agent_name ?? "A CompanyOS agent"} proposed ${proposals.length} action(s) for "${taskTitle}", but they were dropped instead of reaching owner approvals: ${droppedProposalsReason(run)}.`,
    ...lines,
    `Run: ${runId}. Re-run the task with a project attached (or fix the configuration above) to recover this work.`,
  ]
    .join("\n")
    .slice(0, 1000);
  return { title, description };
}

/**
 * Record one high-priority attention item for a run whose proposals
 * were dropped, deduplicated like the failed-run escalation (one open
 * item per task title + project). Returns true when a new item was
 * inserted. Callers keep the recorder's return contract either way.
 */
export async function recordDroppedProposals(
  client: PoolClient,
  runId: string,
  run: ProposalDropRun | null | undefined,
  proposals: ProposalDropItem[],
): Promise<boolean> {
  if (!proposals.length) return false;
  const { title, description } = describeDroppedProposals(run, proposals, runId);
  const projectId = run?.project_id ?? null;
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM attention_items
     WHERE source='agent-router' AND attention_type='agent_proposals_dropped' AND status='open'
       AND title=$1 AND project_id IS NOT DISTINCT FROM $2::uuid
     LIMIT 1`,
    [title, projectId],
  );
  if (existing.rows[0]) return false;
  await client.query(
    `INSERT INTO attention_items (source,attention_type,priority,title,description,status,project_id,updated_at)
     VALUES ('agent-router','agent_proposals_dropped','high',$1,$2,'open',$3,NOW())`,
    [title, description, projectId],
  );
  return true;
}
