// Plain-English command planner: the pure half.
//
// The command router (lib/command-bar.ts) is deliberately rule-based,
// so a terse owner request — "create a task to edit the WordPress
// website and improve the SEO on the page Tired of AI?" — used to
// become a task whose entire brief was that one sentence. The worker
// then had to guess the project, the page, and the scope, and guessed
// wrong often enough to matter (unnamed projects are silently skipped;
// a page edited without a scope lock gets unrelated changes; a partial
// publish payload once wiped a homepage).
//
// The planner closes that gap with an LLM (Llama on the knowledge
// service, reached through lib/integrations/planner.ts) — but the
// model only *proposes* a plan. Everything in this module is the
// deterministic half that makes the proposal safe to act on:
//
// - eligibility: which commands are worth a planner call at all
//   (website-task patterns, and unmatched commands that plausibly ask
//   for work — never questions, never the info branches);
// - the payload: the owner's words plus the context the model needs
//   (agents with their standing playbooks, projects, the WordPress
//   page index) and the expansion rules, encoded once below;
// - validation: the model's JSON is checked strictly — known agents
//   and projects only, 1..MAX_PLAN_TASKS tasks — and every WordPress
//   task is then expanded deterministically (project named, page
//   resolved from the index with its page_id authoritative, scope
//   lock, the real Betheme SEO mechanics, the complete-page publish
//   rule), so the guarantees hold even when the model's own expansion
//   is sloppy;
// - the approval gate: a validated plan is only ever *presented*.
//   Tasks are created when the owner confirms with the same explicit
//   phrases the voice assistant uses for approvals ("yes, approve
//   it"); any other wording decides nothing.
//
// On any planner failure — service down, malformed JSON, an unknown
// agent — the caller falls back to today's rule-based behaviour. The
// planner can make commands better; it can never make them worse.

import {
  hasWebsiteTopic,
  isExplicitTaskCommand,
  isInferredWebsiteTaskCommand,
  isQuestionFormCommand,
  matchProject,
  unmatchedExplicitAssignee,
  type CommandAgent,
  type CommandProject,
} from "./command-bar.ts";

export type PlannerProject = CommandProject;

export type PlannerAgent = CommandAgent & {
  role?: string | null;
  playbook?: string | null;
};

export type PlannerPage = {
  id: number;
  slug: string;
  title: string;
  status?: string;
  template?: string;
};

export type PlannerContext = {
  projects: PlannerProject[];
  agents: PlannerAgent[];
  pages: PlannerPage[];
};

/** One task as the validated plan carries it: names resolved to ids. */
export type ValidatedPlanTask = {
  agentId: string;
  agentName: string;
  projectId: string | null;
  projectName: string | null;
  title: string;
  instructions: string;
  pageId: number | null;
};

export type PlanValidation = { ok: true; tasks: ValidatedPlanTask[] } | { ok: false; error: string };

/** A plan is a small, reviewable unit of work — and one run's proposal
 *  cap is five, so a plan never queues more tasks than that either. */
export const MAX_PLAN_TASKS = 5;
const MAX_TASK_TITLE_CHARS = 300;
const MAX_TASK_INSTRUCTIONS_CHARS = 3000;

/**
 * The WordPress expansion rules, encoded once. They are sent to the
 * model in the planner instructions AND enforced deterministically by
 * expandWordPressTask below — the model is asked to follow them, the
 * validator makes sure the result carries them either way.
 */
export const WORDPRESS_EXPANSION_RULES = [
  "WordPress tasks (the Sky Mountain Graphics website) must be expanded with ALL of the following:",
  "- Name the project and the site explicitly in the instructions (\"Sky Mountain Graphics\" and its WordPress website): the worker silently skips WordPress work that does not name the project.",
  "- Identify the exact page from the wordpress_pages index and state its page_id as authoritative — the agent targets that page by page_id, never by guessing from a title or slug.",
  "- Scope-lock the work: instruct the agent to make only the requested change and change nothing else on the page.",
  "- For SEO work, name the real mechanics: the site has NO SEO plugin; the SEO title and meta description live in the page's Betheme per-page fields \"mfn-meta-seo-title\" and \"mfn-meta-seo-description\". Improve those fields, aligned to the page's keywords.",
  "- Any publish must propose the COMPLETE page content (never a fragment, excerpt, or partial rebuild), with status \"publish\" and template \"elementor_header_footer\", and at most 5 proposed actions in the run, each change as its own owner-approved proposal.",
].join("\n");

export const PLANNER_INSTRUCTIONS = [
  "You are the planning assistant for CompanyOS. The owner gives you a request in plain English; you turn it into a small plan of fully specified tasks for the company's agents.",
  "",
  "Answer with ONLY a JSON object — no prose, no markdown — of exactly this shape:",
  '{"tasks":[{"agent":"<agent name>","project":"<project name or null>","title":"<short imperative title>","instructions":"<complete, self-contained brief for the agent>"}]}',
  "",
  `Rules: at most ${MAX_PLAN_TASKS} tasks, in the order they should be created. Use only the agent and project names from the context below, spelled exactly. Each task's instructions must be complete on their own: the agent sees the task and its standing playbook, not this conversation. Follow each agent's playbook — it is the owner's standing brief for that role. If the request is a question or anything that is not a request for work, return {"tasks":[]}.`,
  "",
  "Website intent: plan a WordPress task ONLY when the request itself asks to change the website. Never invent website or publish tasks from a request that merely lists web services (for example \"HOA websites\" or \"graphic design\") as business context. Assessing or qualifying a prospect's website is Sales work, not an Engineer publish.",
  "",
  WORDPRESS_EXPANSION_RULES,
].join("\n");

function mentionsName(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i").test(text);
}

/**
 * Which commands the planner may see:
 * - inferred website tasks (the expansion engine's home ground);
 * - explicit task commands whose assignee resolves to no agent;
 * - commands no rule matched that still plausibly ask for work —
 *   they mention a task, the website, a known project, or a known
 *   agent. Questions and info requests are never eligible: they keep
 *   today's info-branch / Ask behaviour, with no LLM detour.
 * Explicit task commands with a resolvable assignee match the rules
 * cleanly and keep today's immediate task creation, website topics
 * included: the owner already named the agent and wrote the brief.
 */
export function isPlannerEligible(command: string, projects: PlannerProject[], agents: PlannerAgent[]): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (isExplicitTaskCommand(trimmed)) {
    // An explicit command naming an assignee that resolves to no agent
    // name or role ("Create task for sales manager: …" before roles
    // were matched) must not fall through to immediate creation — it
    // would become an unassigned orphan task. The planner expands it
    // instead; if planning is unavailable the route explains why no
    // task was created.
    if (unmatchedExplicitAssignee(trimmed, agents)) return true;
    // A resolvable assignee makes the command fully specified by the
    // owner — agent plus the whole brief in the text — so it creates
    // its task immediately, even when the work is about the website.
    // (2026-12-02: three fully specified Engineer section commands
    // detoured to the planner, their plan jobs expired, and no task
    // or approval was ever created.)
    return false;
  }
  if (isInferredWebsiteTaskCommand(trimmed)) return true;
  if (isQuestionFormCommand(trimmed)) return false;
  if (/\btask\b/i.test(trimmed)) return true;
  if (hasWebsiteTopic(trimmed)) return true;
  if (matchProject(trimmed, projects)) return true;
  return agents.some((agent) => mentionsName(trimmed, agent.name));
}

/** The JSON body for the knowledge service's /plan/jobs endpoint. */
export function buildPlannerPayload(command: string, context: PlannerContext) {
  return {
    command: command.slice(0, 2000),
    instructions: PLANNER_INSTRUCTIONS,
    agents: context.agents.map((agent) => ({
      name: agent.name,
      role: agent.role ?? null,
      playbook: agent.playbook ? agent.playbook.slice(0, 1500) : null,
    })),
    projects: context.projects.map((project) => ({ name: project.name, slug: project.slug })),
    wordpress_pages: context.pages.map((page) => ({
      id: page.id,
      slug: page.slug,
      title: page.title,
      status: page.status ?? "publish",
    })),
  };
}

function normalizePageText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Resolve the page a piece of task text refers to, from the index:
 * an explicit page_id in the text wins (validated against the index),
 * then a page-title match, then a slug match — the same precedence
 * the worker's run-context loader uses, extended with titles because
 * owners name pages by title ("the page Tired of AI?").
 */
export function resolvePlanPage(text: string, pages: PlannerPage[]): PlannerPage | null {
  const idMatch = text.match(/(?:page_id|page id|page)\s*#?\s*(\d{1,9})/i) ?? text.match(/#(\d{1,9})\b/);
  if (idMatch) {
    const byId = pages.find((page) => page.id === Number(idMatch[1]));
    if (byId) return byId;
  }
  const normalized = ` ${normalizePageText(text)} `;
  const byTitle = [...pages]
    .sort((a, b) => b.title.length - a.title.length)
    .find((page) => {
      const title = normalizePageText(page.title);
      return title.length >= 3 && normalized.includes(` ${title} `);
    });
  if (byTitle) return byTitle;
  const lower = text.toLowerCase();
  return pages.find((page) => page.slug.length >= 3 && lower.includes(page.slug)) ?? null;
}

function isSeoWork(text: string): boolean {
  return /\bseo\b/i.test(text) || /\bmeta (title|description)\b/i.test(text);
}

function isWordPressText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("wordpress") ||
    lower.includes("website") ||
    lower.includes("landing page") ||
    lower.includes("web page")
  );
}

/**
 * The verbs that make a task website *work* — a request to change the
 * site, as opposed to text that merely mentions the website, a page,
 * or a web service the business sells. Assessing, qualifying, or
 * confirming something about a website carries none of these.
 * (Stems, so the common inflections — update/updates/updated/
 * updating, publish/publishes/published — all match.)
 */
const WEBSITE_CHANGE_VERB =
  /\b(?:add|build|chang|creat|delet|edit|fix|improv|insert|mov|optimiz|post|publish|redesign|remov|replac|revis|rewrit|updat|upload)(?:e|es|s|ed|ing)?\b/i;

/**
 * Whether a task's own text asks to change the website: a change verb
 * AND a target — a page resolved from the task text itself (an
 * explicit page_id it carries included) or an explicit WordPress /
 * website mention in the task text. The owner's command is never
 * consulted: it carries business context (service names, page names)
 * that is not, by itself, website work.
 */
function hasWebsiteChangeIntent(text: string, page: PlannerPage | null): boolean {
  if (!WEBSITE_CHANGE_VERB.test(text)) return false;
  return page !== null || isWordPressText(text);
}

type Expansion = {
  title: string;
  instructions: string;
  project: PlannerProject | null;
  pageId: number | null;
};

/**
 * Deterministically expand one WordPress task: name the project and
 * site, resolve the page (page_id authoritative, and carried in the
 * title so the worker's run-context loader targets the same page),
 * append the scope lock, the Betheme SEO mechanics when the work is
 * SEO, and the complete-page publish rule. This runs whether or not
 * the model remembered to do any of it itself.
 */
function expandWordPressTask(
  draft: { title: string; instructions: string },
  websiteProject: PlannerProject | null,
  page: PlannerPage | null,
): Expansion {
  const project = websiteProject;
  const lines = [
    "WordPress expansion (added by the CompanyOS planner — follow exactly):",
    project
      ? `- Project and site: ${project.name} — the ${project.name} WordPress website. Work only on that site; WordPress tasks that do not name the project are skipped by the worker.`
      : "- Project and site: the Sky Mountain Graphics WordPress website. Work only on that site; WordPress tasks that do not name the project are skipped by the worker.",
    page
      ? `- Target page: "${page.title}" — page_id ${page.id}, slug /${page.slug}/. The page_id is authoritative: target this exact page by page_id, not by title or slug.`
      : "- Target page: identify the page from the WordPress page index in your run context before editing; never guess a page_id.",
    "- Scope lock: make only the change described in this task. Change nothing else on the page — no other sections, wording, images, menus, settings, or other pages.",
  ];
  if (isSeoWork(`${draft.title} ${draft.instructions}`)) {
    lines.push(
      '- SEO mechanics: the site has no SEO plugin. The SEO title and meta description live in the page\'s Betheme per-page fields "mfn-meta-seo-title" and "mfn-meta-seo-description" — improve those fields, aligned to the page\'s existing keywords and service terms, and leave every other field and all page content unchanged.',
    );
  }
  lines.push(
    '- Publishing: any publish proposal must carry the page\'s COMPLETE content (never a fragment, excerpt, or partial rebuild), with status "publish" and template "elementor_header_footer". Propose at most 5 actions in the run, each change as its own proposal for owner approval.',
  );
  const title =
    page && !/page_id\s*\d+/i.test(draft.title) ? `${draft.title} (page_id ${page.id})`.slice(0, MAX_TASK_TITLE_CHARS) : draft.title;
  return {
    title,
    instructions: `${draft.instructions}\n\n${lines.join("\n")}`.slice(0, MAX_TASK_INSTRUCTIONS_CHARS),
    project,
    pageId: page?.id ?? null,
  };
}

function boundedText(value: unknown, limit: number): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function findByName<T extends { name: string }>(items: T[], name: string): T | null {
  return items.find((item) => item.name.toLowerCase() === name.toLowerCase()) ?? null;
}

/**
 * Validate the model's raw plan JSON strictly and expand it into the
 * plan the owner will be shown. Anything off-spec — not an object, no
 * tasks, too many tasks, an unknown agent or project, a WordPress
 * task pointed at the wrong project — invalidates the whole plan;
 * the caller then falls back to the rule-based behaviour, so a bad
 * plan is never half-applied.
 */
export function validatePlan(raw: unknown, context: PlannerContext, command: string): PlanValidation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Planner output was not a JSON object." };
  }
  const rawTasks = (raw as Record<string, unknown>).tasks;
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    return { ok: false, error: "Planner returned no tasks." };
  }
  if (rawTasks.length > MAX_PLAN_TASKS) {
    return { ok: false, error: `Planner returned ${rawTasks.length} tasks; a plan holds at most ${MAX_PLAN_TASKS}.` };
  }

  // The project a WordPress task belongs to: the one the owner's own
  // words resolve to, else the Graphics project (the website owner) —
  // the same fallback the command router uses.
  const websiteProject =
    matchProject(command, context.projects) ??
    context.projects.find((project) => project.name.toLowerCase().includes("graphics")) ??
    null;

  const tasks: ValidatedPlanTask[] = [];
  for (const [index, item] of rawTasks.entries()) {
    const label = `Task ${index + 1}`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `${label} was not a JSON object.` };
    }
    const record = item as Record<string, unknown>;
    const title = boundedText(record.title, MAX_TASK_TITLE_CHARS);
    if (!title) return { ok: false, error: `${label} has no title.` };
    const instructions = boundedText(record.instructions, MAX_TASK_INSTRUCTIONS_CHARS) || title;

    const agentName = boundedText(record.agent, 80);
    const agent = agentName ? findByName(context.agents, agentName) : null;
    if (!agent) return { ok: false, error: `${label} names an unknown agent: ${agentName || "(none)"}.` };

    const projectName = boundedText(record.project, 120);
    let project: PlannerProject | null = null;
    if (projectName) {
      project =
        findByName(context.projects, projectName) ??
        context.projects.find((candidate) => candidate.slug.toLowerCase() === projectName.toLowerCase()) ??
        null;
      if (!project) return { ok: false, error: `${label} names an unknown project: ${projectName}.` };
    }

    const text = `${title} ${instructions}`;
    // The expansion is gated on the task's OWN text (see
    // hasWebsiteChangeIntent). The owner's command used to be searched
    // for a page too — and twice on 2026-12-01 its business context
    // glued unrelated Sales work onto live pages: a confirmation
    // listing services ("HOA websites", "graphic design") expanded
    // into Engineer publishes, and a prospect-qualification task
    // resolved to the Contact page (page_id 101) because the command
    // mentioned one. A page named only in the command no longer
    // resolves, and a task with no website-change verb never expands.
    const page = resolvePlanPage(text, context.pages);
    if (hasWebsiteChangeIntent(text, page)) {
      if (project && websiteProject && project.id !== websiteProject.id) {
        return { ok: false, error: `${label} is WordPress work but names ${project.name}; the website belongs to ${websiteProject.name}.` };
      }
      const expanded = expandWordPressTask({ title, instructions }, websiteProject ?? project, page);
      tasks.push({
        agentId: agent.id,
        agentName: agent.name,
        projectId: expanded.project?.id ?? null,
        projectName: expanded.project?.name ?? null,
        title: expanded.title,
        instructions: expanded.instructions,
        pageId: expanded.pageId,
      });
      continue;
    }

    tasks.push({
      agentId: agent.id,
      agentName: agent.name,
      projectId: project?.id ?? null,
      projectName: project?.name ?? null,
      title,
      instructions,
      pageId: null,
    });
  }
  return { ok: true, tasks };
}

/** The plan as presented to the owner for approval — in the panel,
 *  and as the spoken summary. States the gate plainly: nothing exists
 *  until the owner confirms with the explicit phrase. */
/**
 * A planned task that will touch the live website — it carries a
 * resolved page_id or the WordPress expansion's publish rules — is
 * flagged in the presented plan, so a publish can never slip past the
 * owner as just another line item.
 */
function isWebsitePublishTask(task: ValidatedPlanTask): boolean {
  return task.pageId !== null || task.instructions.includes("WordPress expansion (added by the CompanyOS planner");
}

export function formatPlanMessage(command: string, tasks: ValidatedPlanTask[]): string {
  const lines = [
    `I expanded "${command}" into a plan of ${tasks.length} task${tasks.length === 1 ? "" : "s"}. Nothing is created yet — review it, then say "yes, approve it" to create the tasks in order, or "yes, reject it" to discard the plan.`,
    ...tasks.map(
      (task, index) =>
        `${index + 1}. [${task.agentName}${task.projectName ? ` · ${task.projectName}` : ""}] ${task.title}${isWebsitePublishTask(task) ? " ⚠ WEBSITE PUBLISH" : ""}`,
    ),
  ];
  return lines.join("\n");
}

// The plan-approval gate uses exactly the voice assistant's approval
// phrases: an explicit "yes, approve it" / "yes, reject it" (or the
// confirm variants). A bare "yes" never decides anything.
const PLAN_APPROVE_PHRASES = new Set(["yes approve it", "yes approve", "confirm approval", "yes confirm approval"]);
const PLAN_REJECT_PHRASES = new Set(["yes reject it", "yes reject", "confirm rejection", "yes confirm rejection"]);

export function planDecisionForPhrase(text: string): "approved" | "rejected" | null {
  const normalized = text
    .toLowerCase()
    .replace(/[.,!?;:'"]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (PLAN_APPROVE_PHRASES.has(normalized)) return "approved";
  if (PLAN_REJECT_PHRASES.has(normalized)) return "rejected";
  return null;
}
