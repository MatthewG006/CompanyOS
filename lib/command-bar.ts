// Pure parsing for the Command Center command bar (app/api/command/route.ts).
//
// The route used to interleave these heuristics with its info branches, which
// caused three bugs: explicit "create task" commands that merely mentioned a
// project/agent/finance topic were swallowed by the info branches that ran
// first; any command starting with "please"/"request" or mentioning a website
// created a task (questions included); and project/agent matching depended on
// array order. Keeping the parsing here makes those rules unit-testable —
// see tests/command-bar.test.ts.

export type CommandProject = {
  id: string;
  name: string;
  slug: string;
};

export type CommandAgent = {
  id: string;
  name: string;
  role?: string | null;
};

export type TaskDraft = {
  title: string;
  project: CommandProject | null;
  agent: CommandAgent | null;
  /** The "for <X>" assignee the command named when X matches no agent
   * name or role. Such a draft must NOT be created as-is: an unassigned
   * task never runs (the 2026-12-01 "sales manager" orphans). The route
   * sends these to the planner, or explains the problem. */
  unmatchedAssignee?: string | null;
};

const EXPLICIT_TASK_PREFIX = /^(create task|add task|new task|task:)/i;
const ARTICLE_TASK_PREFIX = /^(?:create|add|new) a task\s+/i;
const EXPLICIT_TASK_WORD = /^task\s/i;

// Topics that mark a command as being about the website. Used both for the
// Graphics project fallback and for inferred task detection.
const WEBSITE_TOPICS = ["wordpress", "website", "landing page"];

// First words that make a website command an imperative task request.
const TASK_IMPERATIVES = new Set([
  "build",
  "create",
  "update",
  "fix",
  "redesign",
  "publish",
  "launch",
  "make",
  "add",
  "write",
  "design",
]);

// First words that mark a command as a question or info request, never a
// task — even when it mentions the website. "please" and "request" live here
// (and nowhere else): politeness is not a task trigger.
const INFO_STARTERS = new Set([
  "how",
  "what",
  "why",
  "when",
  "is",
  "are",
  "do",
  "does",
  "can",
  "could",
  "show",
  "list",
  "check",
  "please",
  "request",
]);

function firstWord(command: string): string {
  return command.trim().toLowerCase().match(/^[a-z]+/)?.[0] ?? "";
}

export function hasWebsiteTopic(text: string): boolean {
  const lower = text.toLowerCase();
  return WEBSITE_TOPICS.some((topic) => lower.includes(topic));
}

function mentionsWord(text: string, word: string): boolean {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i").test(text);
}

/**
 * Match the project a piece of text refers to:
 * 1. the longest full project name or slug that appears in the text, so
 *    "Sky Mountain Graphics" beats "Sky Mountain Cloud" when both appear;
 * 2. otherwise the project whose distinctive last name word (Cloud, Plants,
 *    Graphics) appears as a whole word — only when exactly one project
 *    matches that way;
 * 3. otherwise, for wordpress / landing page / graphics work, the Graphics
 *    project, preserving the previous fallback behaviour. A bare "website"
 *    mention deliberately does not trigger this fallback.
 */
export function matchProject(text: string, projects: CommandProject[]): CommandProject | null {
  const lower = text.toLowerCase();

  let best: CommandProject | null = null;
  let bestLength = 0;
  for (const project of projects) {
    const candidates = [project.name.toLowerCase(), project.slug.toLowerCase(), project.slug.replace(/-/g, " ")];
    for (const candidate of candidates) {
      if (candidate && lower.includes(candidate) && candidate.length > bestLength) {
        best = project;
        bestLength = candidate.length;
      }
    }
  }
  if (best) return best;

  const distinctiveMatches = projects.filter((project) => {
    const words = project.name.trim().toLowerCase().split(/\s+/);
    const distinctive = words[words.length - 1];
    return distinctive ? mentionsWord(lower, distinctive) : false;
  });
  if (distinctiveMatches.length === 1) return distinctiveMatches[0];

  if (lower.includes("wordpress") || lower.includes("landing page") || lower.includes("graphics")) {
    return projects.find((project) => project.name.toLowerCase().includes("graphics")) ?? null;
  }
  return null;
}

/**
 * The agent website/design/page tasks are auto-assigned to. Engineer is
 * preferred over Designer deterministically, regardless of the order the
 * agents happen to be listed in.
 */
export function findWebsiteAgent(agents: CommandAgent[]): CommandAgent | null {
  return (
    agents.find((agent) => agent.name.toLowerCase() === "engineer") ??
    agents.find((agent) => agent.name.toLowerCase() === "designer") ??
    null
  );
}

/**
 * Resolve an assignee the owner named to an agent: by exact agent name
 * first, then by exact role — both case-insensitive. Owners address
 * agents by their job titles ("sales manager", "software engineer"),
 * and the agent NAMED "Sales" carries the role "Sales Manager", so a
 * name-only match silently missed it and produced orphan tasks with
 * no assignee that never ran (diagnosed live 2026-12-01).
 */
export function findAgentByNameOrRole(text: string, agents: CommandAgent[]): CommandAgent | null {
  const needle = text.trim().toLowerCase();
  if (!needle) return null;
  return (
    agents.find((agent) => agent.name.toLowerCase() === needle) ??
    agents.find((agent) => agent.role?.trim().toLowerCase() === needle) ??
    null
  );
}

type AssigneeParse =
  | { agent: CommandAgent; unmatched: null; title: string }
  | { agent: null; unmatched: string; title: null }
  | { agent: null; unmatched: null; title: null };

/**
 * The longest run of opening words that begins some agent's name or
 * role without completing it ("sales" opening "Sales Manager"), or
 * null when the words open no agent reference at all. A complete
 * match would have resolved in parseAssigneePrefix, so only a
 * partial opener can reach this.
 */
function agentLikeOpener(words: string[], agents: CommandAgent[]): string | null {
  const lowered = words.map((word) => word.toLowerCase());
  let best = 0;
  for (const agent of agents) {
    for (const text of [agent.name, agent.role ?? ""]) {
      const parts = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
      let length = 0;
      while (length < parts.length && length < lowered.length && parts[length] === lowered[length]) length++;
      if (length > 0 && length < parts.length) best = Math.max(best, length);
    }
  }
  return best > 0 ? words.slice(0, best).join(" ") : null;
}

/**
 * Parse a leading "for <assignee>" / "to <assignee>" assignment off a
 * task draft's text. Two shapes:
 *
 * - Separated: "for <Agent>: <title>" (a ":" or "-" after the name) —
 *   the original form. A name that resolves to no agent is flagged
 *   unmatched, exactly as before.
 * - Bare: "for <Agent> <title>" with no separator. Only the colon
 *   form used to be read, so "Create task for sales research cold
 *   email outreach that converts" became an unassigned task titled
 *   "for sales research …" (live orphans, 2026-12-08). The words
 *   right after "for"/"to" are now resolved against agent names and
 *   roles, longest first, so "sales manager" (a role) beats "sales"
 *   (the name); in the "for <Agent> to <title>" shape the infinitive
 *   "to" is stripped from the title. When nothing resolves but the
 *   words still open like an agent reference ("sales manger …"),
 *   the attempt is flagged unmatched so the route detours to the
 *   planner instead of creating an orphan. Ordinary "for …" text
 *   ("for the website redesign") is no assignee attempt at all and
 *   stays part of the title.
 */
function parseAssigneePrefix(raw: string, agents: CommandAgent[]): AssigneeParse {
  const separated = raw.match(/^(?:for|to)\s+([a-zA-Z0-9\s]+?)\s*[:-]\s*(.*)$/i);
  if (separated) {
    const found = findAgentByNameOrRole(separated[1], agents);
    return found
      ? { agent: found, unmatched: null, title: separated[2].trim() }
      : { agent: null, unmatched: separated[1].trim(), title: null };
  }

  const bare = raw.match(/^(for|to)\s+(.+)$/i);
  if (!bare) return { agent: null, unmatched: null, title: null };
  const words = bare[2].trim().split(/\s+/);
  const maxWords = Math.max(
    1,
    ...agents.flatMap((agent) =>
      [agent.name, agent.role ?? ""].map((text) => text.trim().split(/\s+/).filter(Boolean).length),
    ),
  );
  for (let length = Math.min(maxWords, words.length); length >= 1; length--) {
    const found = findAgentByNameOrRole(words.slice(0, length).join(" "), agents);
    if (found) {
      let title = words.slice(length).join(" ");
      if (bare[1].toLowerCase() === "for") title = title.replace(/^to\s+/i, "");
      return { agent: found, unmatched: null, title: title.trim() };
    }
  }

  const opener = agentLikeOpener(words, agents);
  return opener
    ? { agent: null, unmatched: opener, title: null }
    : { agent: null, unmatched: null, title: null };
}

function buildDraft(title: string, projects: CommandProject[], agents: CommandAgent[]): TaskDraft {
  let raw = title.trim();
  let agent: CommandAgent | null = null;
  let unmatchedAssignee: string | null = null;

  // "for <Agent>: <title>" / "for <Agent> <title>" explicit assignment.
  const assignee = parseAssigneePrefix(raw, agents);
  if (assignee.agent) {
    agent = assignee.agent;
    raw = assignee.title;
  } else if (assignee.unmatched) {
    // The owner named an assignee we cannot resolve. Flag it instead
    // of quietly keeping the text and creating an unassigned task:
    // the route routes these to the planner or explains the problem.
    unmatchedAssignee = assignee.unmatched;
  }

  const project = matchProject(raw, projects);

  if (!agent && !unmatchedAssignee) {
    const lower = raw.toLowerCase();
    if (lower.includes("design") || lower.includes("page") || hasWebsiteTopic(lower)) {
      agent = findWebsiteAgent(agents);
    }
  }

  return { title: raw, project, agent, unmatchedAssignee };
}

/**
 * Question / info-request form: the command opens with an info word
 * ("how", "what", "show", "please", …), so it asks about the business
 * rather than requesting work. A trailing "?" is deliberately NOT a
 * signal here — page names can end with one ("Tired of AI?"), and the
 * planner (lib/planner.ts) relies on this to leave questions to the
 * info branches and the Ask fallback.
 */
export function isQuestionFormCommand(command: string): boolean {
  return INFO_STARTERS.has(firstWord(command));
}

/**
 * Explicit task commands: "create task …", "add task …", "new task …",
 * "task: …", "task …" — plus the article form "create a task …" when
 * it names an assignee ("create a task for sales to …", the shape
 * behind the 2026-12-08 orphans). The bare article form ("create a
 * task to edit the WordPress website …") is deliberately NOT an
 * explicit command: it is the planner's natural-language form, and
 * creating it rule-based would hand the worker a mangled one-line
 * brief instead of an expanded plan.
 */
export function isExplicitTaskCommand(command: string): boolean {
  const trimmed = command.trim();
  if (EXPLICIT_TASK_PREFIX.test(trimmed) || EXPLICIT_TASK_WORD.test(trimmed)) return true;
  const article = trimmed.match(ARTICLE_TASK_PREFIX);
  return article ? /^for\s/i.test(trimmed.slice(article[0].length)) : false;
}

/**
 * Build a draft from an explicit task command, or return null when the
 * command is not one. The title keeps whatever follows the prefix (a leading
 * "please" after the prefix is stripped too); it may be empty, which the
 * route turns into its task-create-help response.
 */
/** An explicit task command with its prefix (and a leading "please") stripped. */
function stripExplicitPrefix(command: string): string {
  return command
    .trim()
    .replace(/^((?:create|add|new)(?: a)? task|task)\s*[:-]?\s*/i, "")
    .replace(/^please\s*[:-]?\s*/i, "")
    .trim();
}

export function buildExplicitTaskDraft(
  command: string,
  projects: CommandProject[],
  agents: CommandAgent[],
): TaskDraft | null {
  if (!isExplicitTaskCommand(command)) return null;
  return buildDraft(stripExplicitPrefix(command), projects, agents);
}

/**
 * The assignee an explicit task command names ("Create task for X: …",
 * or the bare "Create task for X …" form) when X resolves to no agent
 * name or role — otherwise null. The planner uses this to claim such
 * commands for expansion instead of letting them become unassigned
 * orphan tasks.
 */
export function unmatchedExplicitAssignee(command: string, agents: CommandAgent[]): string | null {
  if (!isExplicitTaskCommand(command)) return null;
  const parsed = parseAssigneePrefix(stripExplicitPrefix(command), agents);
  return parsed.agent ? null : parsed.unmatched;
}

/**
 * Inferred website tasks: a command about wordpress / the website / a landing
 * page that is phrased as an imperative ("Update the landing page hero"),
 * not as a question or info request ("How is our website doing?",
 * "Please show me the website stats", "Request status of …"). Anything
 * starting with "please" or "request" is an info request by definition here.
 */
export function isInferredWebsiteTaskCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!hasWebsiteTopic(trimmed)) return false;
  if (trimmed.endsWith("?")) return false;
  const first = firstWord(trimmed);
  if (INFO_STARTERS.has(first)) return false;
  return TASK_IMPERATIVES.has(first);
}

/**
 * Build a draft from an inferred website task command, or return null when
 * the command is not one. There is no prefix to strip: the whole command is
 * the task title, as it was when keyword matching created these tasks.
 */
export function buildInferredTaskDraft(
  command: string,
  projects: CommandProject[],
  agents: CommandAgent[],
): TaskDraft | null {
  if (!isInferredWebsiteTaskCommand(command)) return null;
  return buildDraft(command.trim(), projects, agents);
}
