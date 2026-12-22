// Self-improvement loop (improvement pack): agents research from the
// context CompanyOS gives them and propose structured improvements for
// owner approval. Codex runs with network disabled (router.ts /
// agent-worker.mjs), so "research" here is analysis of Company Brain
// context plus clearly-flagged gaps the owner (via Muse) can feed
// with live web research. Nothing here acts: a proposal becomes an
// approval, and only an approved proposal creates a follow-up task.

export const IMPROVEMENT_AREAS = ["sales", "marketing", "operations", "product", "finance", "support"] as const;
export type ImprovementArea = (typeof IMPROVEMENT_AREAS)[number];
export const IMPROVEMENT_EFFORTS = ["small", "medium", "large"] as const;
export type ImprovementEffort = (typeof IMPROVEMENT_EFFORTS)[number];

export type ImprovementProposal = {
  title: string;
  area: ImprovementArea;
  problem: string;
  evidence: string;
  expectedImpact: string;
  effort: ImprovementEffort;
  nextStep: string;
  dedupeKey: string;
};

function bounded(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  return Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127 ? " " : character;
  }).join("").trim().slice(0, limit);
}

/** Stable dedupe key: same area + same normalized title = same idea. */
export function improvementDedupeKey(area: string, title: string): string {
  const normalized = title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, "-").slice(0, 120);
  return `${area}:${normalized}`;
}

export function parseImprovementProposal(value: Record<string, unknown>): ImprovementProposal | null {
  if (value.type !== "propose_improvement") return null;
  const title = bounded(value.title, 160);
  const area = IMPROVEMENT_AREAS.includes(value.area as ImprovementArea) ? (value.area as ImprovementArea) : null;
  const problem = bounded(value.problem, 800);
  const evidence = bounded(value.evidence, 800);
  const expectedImpact = bounded(value.expected_impact, 500);
  const effort = IMPROVEMENT_EFFORTS.includes(value.effort as ImprovementEffort) ? (value.effort as ImprovementEffort) : null;
  const nextStep = bounded(value.next_step, 500);
  if (!title || !area || problem.length < 20 || evidence.length < 10 || !expectedImpact || !effort || nextStep.length < 10) return null;
  return { title, area, problem, evidence, expectedImpact, effort, nextStep, dedupeKey: improvementDedupeKey(area, title) };
}

export function improvementApprovalPayload(proposal: ImprovementProposal): Record<string, unknown> {
  return {
    title: proposal.title,
    area: proposal.area,
    problem: proposal.problem,
    evidence: proposal.evidence,
    expected_impact: proposal.expectedImpact,
    effort: proposal.effort,
    next_step: proposal.nextStep,
    dedupe_key: proposal.dedupeKey,
  };
}

/** Rotating research topics per area; schedules tell the agent to take
 * the first topic not covered in its recent improvement history. */
export const IMPROVEMENT_TOPICS: Record<string, string[]> = {
  sales: ["offer packaging and pricing clarity", "follow-up cadence and reply handling", "referral partner channels", "qualification criteria and pipeline hygiene", "first-contact angles that earn replies"],
  marketing: ["content formats that earn engagement", "local search and Google Business Profile", "lead magnet and email list growth", "landing page conversion", "review and reputation building"],
  research: ["competitor offers in the local market", "new channels for the three businesses", "pricing benchmarks", "customer objections and how to answer them", "partnerships and directories"],
  operations: ["weekly owner time sinks to automate", "approval queue bottlenecks", "recurring work that should be a schedule", "metrics the owner should see weekly", "handoffs between agents that drop work"],
};

export const IMPROVEMENT_SCHEDULES = [
  { agent: "Marketing", title: "Weekly marketing improvement research", daysOfWeek: [2], time: "10:00", area: "marketing" },
  { agent: "Research", title: "Weekly research and improvement scan", daysOfWeek: [3], time: "10:00", area: "research" },
  { agent: "Sales", title: "Weekly sales improvement research", daysOfWeek: [4], time: "10:00", area: "sales" },
  { agent: "CEO", title: "Weekly operations improvement review", daysOfWeek: [5], time: "10:00", area: "operations" },
] as const;

export function improvementInstructions(area: string): string {
  const topics = (IMPROVEMENT_TOPICS[area] ?? []).join("; ");
  return `Self-improvement research (${area}): analyze the Company Brain context you are given. You have NO live web access, so base every claim on that context and flag any outside fact you would need as a research gap for the owner instead of inventing it. Use research_briefs in context as your outside evidence, cite the brief date and source in evidence, and flag anything still missing as a research gap. Rotating topics, in order: ${topics}. Pick the first topic not covered by your recent improvement history in context. Propose at most TWO improvements via propose_improvement (title, area, problem, evidence from context, expected_impact, effort small|medium|large, next_step). Never repeat a pending, approved, or recently rejected idea from your improvement history. If nothing credible emerges, propose nothing and say why in the summary. The owner approves before anything changes; an approved proposal becomes a follow-up task.`;
}
