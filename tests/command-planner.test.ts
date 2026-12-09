// Command planner tests.
//
// The planner turns terse owner commands into fully specified agent
// tasks, but only behind strict validation and an explicit owner
// approval — these tests pin the contract that makes that safe:
//   - eligibility: which commands are even offered to the planner
//     (questions and clean info requests never are);
//   - the acceptance example end to end: "improve the SEO on the page
//     Tired of AI?" becomes an Engineer task for Sky Mountain Graphics
//     with page_id 2220 resolved from the index, the scope lock, the
//     real Betheme SEO fields, and the complete-page publish rule;
//   - multi-task decomposition preserving order, with the WordPress
//     expansion applied only to WordPress tasks;
//   - malformed planner output rejected wholesale, so the routes fall
//     back to today's rule-based behaviour;
//   - the decision phrases: a bare "yes" never approves a plan;
//   - source pins: nothing creates a task before the owner's decision
//     (task creation lives only in decidePlan), and the routes keep
//     their rule-based fallbacks.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  buildPlannerPayload,
  formatPlanMessage,
  isPlannerEligible,
  planDecisionForPhrase,
  resolvePlanPage,
  validatePlan,
  type PlannerContext,
} from "../lib/planner.ts";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFile(new URL(path, root), "utf8");

const PROJECTS = [
  { id: "proj-cloud", name: "Sky Mountain Cloud", slug: "sky-mountain-cloud" },
  { id: "proj-plants", name: "Plenty of Plants", slug: "plenty-of-plants" },
  { id: "proj-graphics", name: "Sky Mountain Graphics", slug: "sky-mountain-graphics" },
];

const AGENTS = [
  { id: "agent-engineer", name: "Engineer", role: "WordPress and site engineering", playbook: "Weekly health check." },
  { id: "agent-marketing", name: "Marketing", role: "Content and campaigns", playbook: "Rolling two weeks of posts." },
  { id: "agent-sales", name: "Sales", role: "Lead follow-up", playbook: null },
];

const PAGES = [
  { id: 6, slug: "home", title: "Home" },
  { id: 2220, slug: "tired-of-ai-graphics", title: "Tired of AI?" },
  { id: 2247, slug: "your-90-day-marketing-plan", title: "Your 90-Day Marketing Plan" },
];

const CONTEXT: PlannerContext = { projects: PROJECTS, agents: AGENTS, pages: PAGES };

const ACCEPTANCE_COMMAND = "create a task to edit the WordPress website and improve the SEO on the page Tired of AI?";

test("eligibility: the acceptance command and website tasks are offered to the planner", () => {
  assert.equal(isPlannerEligible(ACCEPTANCE_COMMAND, PROJECTS, AGENTS), true);
  // Inferred website task (imperative + website topic, no prefix).
  assert.equal(isPlannerEligible("Update the WordPress homepage hero", PROJECTS, AGENTS), true);
  // Unmatched but clearly work: names a project, or an agent, or a task.
  assert.equal(isPlannerEligible("Draft the launch announcement for Sky Mountain Graphics", PROJECTS, AGENTS), true);
  assert.equal(isPlannerEligible("Ask Engineer to review the contact page", PROJECTS, AGENTS), true);
  assert.equal(isPlannerEligible("Prepare a task list for the spring cleanup", PROJECTS, AGENTS), true);
});

test("eligibility: questions, info requests and signal-free text are not", () => {
  assert.equal(isPlannerEligible("Show finance", PROJECTS, AGENTS), false);
  assert.equal(isPlannerEligible("How is the Tired of AI page doing?", PROJECTS, AGENTS), false);
  assert.equal(isPlannerEligible("What should we do about SEO?", PROJECTS, AGENTS), false);
  // Explicit task command without a website topic keeps today's
  // immediate rule-based creation — the planner is not consulted.
  assert.equal(isPlannerEligible("Create task: Water the office plants", PROJECTS, AGENTS), false);
  assert.equal(isPlannerEligible("hello there", PROJECTS, AGENTS), false);
  assert.equal(isPlannerEligible("", PROJECTS, AGENTS), false);
});

test("eligibility: an explicit command naming an unresolvable assignee goes to the planner", () => {
  // 2026-12-01: "Create task for sales manager: …" matched no agent
  // (the agent is NAMED Sales) and became orphan tasks. With no name
  // or role match, the planner — not immediate creation — must claim
  // the command, even with no website topic in it.
  const titledAgents = [
    { id: "agent-engineer", name: "Engineer", role: "Software Engineer", playbook: null },
    { id: "agent-sales", name: "Sales", role: "Sales Manager", playbook: null },
  ];
  assert.equal(isPlannerEligible("Create task for wizard: Build a prospecting workflow", PROJECTS, titledAgents), true);
  // A resolvable assignee (by name OR by role) keeps immediate creation.
  assert.equal(isPlannerEligible("Create task for Sales: Build a prospecting workflow", PROJECTS, titledAgents), false);
  assert.equal(isPlannerEligible("Create task for sales manager: Build a prospecting workflow", PROJECTS, titledAgents), false);
});

test("eligibility: no-colon assignees follow the same rule — resolvable creates immediately, unresolvable detours", () => {
  // 2026-12-08: the bare "for <agent>" form used to reach no assignee
  // resolution at all, so these commands created unassigned orphan
  // tasks titled "for sales research …". A resolvable bare assignee
  // is as fully specified as the colon form — immediate creation.
  const titledAgents = [
    { id: "agent-engineer", name: "Engineer", role: "Software Engineer", playbook: null },
    { id: "agent-sales", name: "Sales", role: "Sales Manager", playbook: null },
  ];
  assert.equal(isPlannerEligible("create task for sales research email Outreach that converts", PROJECTS, titledAgents), false);
  assert.equal(isPlannerEligible("Create task for sales research cold email outreach that converts", PROJECTS, titledAgents), false);
  assert.equal(isPlannerEligible("create a task for sales to research email Outreach that converts", PROJECTS, titledAgents), false);
  // Opens like an agent reference but resolves to no name or role:
  // the planner claims it instead of an orphan being created.
  assert.equal(isPlannerEligible("Create task for software enginer rebuild the deploy pipeline", PROJECTS, titledAgents), true);
});

test("eligibility: an explicit command with a resolvable assignee never detours, website topic or not", () => {
  // 2026-12-02: fully specified Engineer section commands containing
  // "WordPress" detoured to the planner, their plan jobs expired, and
  // no task or approval was ever created. The owner named the agent
  // and wrote the whole brief — immediate creation is the contract.
  assert.equal(
    isPlannerEligible("Create task for Engineer: Add a section to the Graphic Design page (page_id 2185) and propose one publish_wordpress_page with the complete page", PROJECTS, AGENTS),
    false,
  );
  assert.equal(
    isPlannerEligible("Create task for Engineer: Update the WordPress homepage hero", PROJECTS, AGENTS),
    false,
  );
});

test("payload: the planner receives the command, playbooks, projects and the page index", () => {
  const payload = buildPlannerPayload(ACCEPTANCE_COMMAND, CONTEXT) as {
    command: string;
    instructions: string;
    agents: Array<{ name: string; playbook: string | null }>;
    projects: Array<{ name: string }>;
    wordpress_pages: Array<{ id: number; slug: string }>;
  };
  assert.equal(payload.command, ACCEPTANCE_COMMAND);
  // The WordPress expansion rules ride in the instructions, once.
  assert.match(payload.instructions, /mfn-meta-seo-title/);
  assert.match(payload.instructions, /mfn-meta-seo-description/);
  assert.match(payload.instructions, /page_id/);
  assert.match(payload.instructions, /COMPLETE/);
  // Playbooks are the agents' standing briefs.
  assert.equal(payload.agents.find((agent) => agent.name === "Marketing")?.playbook, "Rolling two weeks of posts.");
  assert.deepEqual(
    payload.projects.map((project) => project.name),
    ["Sky Mountain Cloud", "Plenty of Plants", "Sky Mountain Graphics"],
  );
  assert.equal(payload.wordpress_pages.find((page) => page.id === 2220)?.slug, "tired-of-ai-graphics");
});

test("acceptance: Tired of AI SEO expands into a fully specified Engineer task", () => {
  // A plausible raw model plan: right agent and intent, none of the
  // operational detail the worker actually needs.
  const rawPlan = {
    tasks: [
      {
        agent: "Engineer",
        project: "Sky Mountain Graphics",
        title: "Improve SEO on the Tired of AI page",
        instructions: "Improve the SEO of the Tired of AI page so it ranks better for AI graphics searches.",
      },
    ],
  };
  const result = validatePlan(rawPlan, CONTEXT, ACCEPTANCE_COMMAND);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.tasks.length, 1);
  const task = result.tasks[0];
  assert.equal(task.agentName, "Engineer");
  assert.equal(task.agentId, "agent-engineer");
  assert.equal(task.projectName, "Sky Mountain Graphics");
  assert.equal(task.projectId, "proj-graphics");
  // The page is resolved from the index and the page_id is stated as
  // authoritative, in the instructions and in the title (the worker's
  // context loader keys off the title).
  assert.equal(task.pageId, 2220);
  assert.match(task.title, /\(page_id 2220\)/);
  assert.match(task.instructions, /page_id 2220/);
  assert.match(task.instructions, /\/tired-of-ai-graphics\//);
  assert.match(task.instructions, /authoritative/);
  // The project and the WordPress site are named explicitly.
  assert.match(task.instructions, /Sky Mountain Graphics WordPress/);
  // Scope lock.
  assert.match(task.instructions, /Scope lock: make only the change described in this task/);
  assert.match(task.instructions, /Change nothing else/);
  // SEO mechanics: no plugin, the real Betheme fields, keyword alignment.
  assert.match(task.instructions, /no SEO plugin/);
  assert.match(task.instructions, /mfn-meta-seo-title/);
  assert.match(task.instructions, /mfn-meta-seo-description/);
  assert.match(task.instructions, /keywords/);
  // Complete-page publish rule.
  assert.match(task.instructions, /COMPLETE/);
  assert.match(task.instructions, /"publish"/);
  assert.match(task.instructions, /elementor_header_footer/);
  // The model's own words survive — expansion appends, never replaces.
  assert.match(task.instructions, /ranks better for AI graphics searches/);
});

test("page resolution: explicit page_id wins, titles and slugs resolve, unknown pages do not", () => {
  assert.equal(resolvePlanPage("Fix page_id 2247 please", PAGES)?.id, 2247);
  assert.equal(resolvePlanPage("Improve the Tired of AI page", PAGES)?.id, 2220);
  assert.equal(resolvePlanPage("Edit /your-90-day-marketing-plan/ now", PAGES)?.id, 2247);
  assert.equal(resolvePlanPage("Improve the Nonexistent Page", PAGES), null);
  // An explicit id that is not in the index is not trusted.
  assert.equal(resolvePlanPage("Fix page_id 9999 please", PAGES), null);
});

test("multi-task plans preserve order and expand only the WordPress tasks", () => {
  const rawPlan = {
    tasks: [
      {
        agent: "Marketing",
        project: "Sky Mountain Graphics",
        title: "Draft the December content calendar",
        instructions: "Draft two weeks of social posts for Sky Mountain Graphics.",
      },
      {
        agent: "Engineer",
        project: "Sky Mountain Graphics",
        title: "Fix the WordPress contact page form",
        instructions: "The WordPress contact page form is not submitting; diagnose and fix it.",
      },
    ],
  };
  const result = validatePlan(rawPlan, CONTEXT, "Plan the December push for Sky Mountain Graphics and fix the WordPress contact page");
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(
    result.tasks.map((task) => task.agentName),
    ["Marketing", "Engineer"],
  );
  // The marketing task is untouched by the WordPress expansion.
  assert.doesNotMatch(result.tasks[0].instructions, /Scope lock/);
  assert.equal(result.tasks[0].pageId, null);
  // The WordPress task gets the full expansion even though no page
  // resolved — it must identify its page from the index, never guess.
  assert.match(result.tasks[1].instructions, /Sky Mountain Graphics WordPress/);
  assert.match(result.tasks[1].instructions, /Scope lock/);
  assert.match(result.tasks[1].instructions, /never guess a page_id/);
  assert.equal(result.tasks[1].pageId, null);
});

test("a WordPress task pointed at the wrong project invalidates the whole plan", () => {
  const rawPlan = {
    tasks: [
      {
        agent: "Engineer",
        project: "Plenty of Plants",
        title: "Improve SEO on the Tired of AI page",
        instructions: "Improve the SEO of the Tired of AI page.",
      },
    ],
  };
  const result = validatePlan(rawPlan, CONTEXT, ACCEPTANCE_COMMAND);
  assert.equal(result.ok, false);
});

test("malformed planner output is rejected wholesale", () => {
  const bad: Array<[string, unknown]> = [
    ["not an object", "plan please"],
    ["null", null],
    ["missing tasks", { plan: [] }],
    ["tasks not an array", { tasks: "one task" }],
    ["empty plan", { tasks: [] }],
    [
      "too many tasks",
      {
        tasks: Array.from({ length: 6 }, (_, index) => ({
          agent: "Engineer",
          title: `Task ${index + 1}`,
          instructions: "Do it.",
        })),
      },
    ],
    ["unknown agent", { tasks: [{ agent: "Wizard", title: "Do magic", instructions: "Wave the wand." }] }],
    ["unknown project", { tasks: [{ agent: "Engineer", project: "Acme Corp", title: "Do work", instructions: "Work." }] }],
    ["missing title", { tasks: [{ agent: "Engineer", instructions: "Work without a title." }] }],
    ["blank title", { tasks: [{ agent: "Engineer", title: "   ", instructions: "Work." }] }],
  ];
  for (const [label, raw] of bad) {
    const result = validatePlan(raw, CONTEXT, ACCEPTANCE_COMMAND);
    assert.equal(result.ok, false, `expected rejection: ${label}`);
  }
});

test("decision phrases: only the explicit phrases decide a plan", () => {
  assert.equal(planDecisionForPhrase("yes, approve it"), "approved");
  assert.equal(planDecisionForPhrase("Yes approve it!"), "approved");
  assert.equal(planDecisionForPhrase("yes approve"), "approved");
  assert.equal(planDecisionForPhrase("yes, reject it"), "rejected");
  // A bare yes — or anything that is not an exact gate phrase — never decides.
  assert.equal(planDecisionForPhrase("yes"), null);
  assert.equal(planDecisionForPhrase("approve it"), null);
  assert.equal(planDecisionForPhrase("sounds good, approve it"), null);
  assert.equal(planDecisionForPhrase("create a task to fix the website"), null);
});

test("the presented plan states that nothing is created before approval", () => {
  const result = validatePlan(
    { tasks: [{ agent: "Engineer", project: "Sky Mountain Graphics", title: "Improve SEO on the Tired of AI page", instructions: "Improve the SEO." }] },
    CONTEXT,
    ACCEPTANCE_COMMAND,
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const message = formatPlanMessage(ACCEPTANCE_COMMAND, result.tasks);
  assert.match(message, /Nothing is created yet/);
  assert.match(message, /yes, approve it/);
  assert.match(message, /1\. \[Engineer · Sky Mountain Graphics\] Improve SEO on the Tired of AI page/);
});

test("schema carries the pending-plan state", async () => {
  const schema = await read("db/schema.sql");
  assert.match(schema, /CREATE TABLE IF NOT EXISTS command_plans/);
  assert.match(schema, /'planning','pending','approved','rejected','superseded','invalid'/);
  assert.match(schema, /created_task_ids JSONB/);
});

test("no task is created before approval: creation lives only in the decision path", async () => {
  const [plannerIntegration, planRoute, commandRoute] = await Promise.all([
    read("lib/integrations/planner.ts"),
    read("app/api/command/plan/route.ts"),
    read("app/api/command/route.ts"),
  ]);
  // The plan route itself never inserts tasks — it validates, stores
  // and delegates decisions.
  assert.doesNotMatch(planRoute, /INSERT INTO tasks/);
  assert.match(planRoute, /validatePlan\(/);
  assert.match(planRoute, /decidePlan\(/);
  // Task inserts for plans exist exactly once: inside the approval
  // path of the planner integration, which also queues execution the
  // CommandBar way and is idempotent on an already-decided plan.
  assert.match(plannerIntegration, /export async function decidePlan/);
  assert.match(plannerIntegration, /alreadyDecided/);
  assert.match(plannerIntegration, /source: "owner_plan"/);
  assert.match(plannerIntegration, /queueTaskExecution\(client, \{/);
  assert.equal((plannerIntegration.match(/INSERT INTO tasks/g) ?? []).length, 1);
  // The planner talks to the knowledge service on the Ask/Mechanic
  // job pattern.
  assert.match(plannerIntegration, /\/plan\/jobs/);
  // The command route attempts the planner but keeps the rule-based
  // creation as its fallback in both task branches.
  assert.match(commandRoute, /tryStartPlan/);
  assert.match(commandRoute, /planDecisionForPhrase\(command\)/);
  assert.match(commandRoute, /createTask\(buildExplicitTaskDraft\(command, data\.projects, data\.agents\)\)/);
  assert.match(commandRoute, /createTask\(buildInferredTaskDraft\(command, data\.projects, data\.agents\)\)/);
});

test("the assistant panel polls plans and gates creation on the explicit phrases", async () => {
  const panel = await read("components/VoiceAssistant.tsx");
  assert.match(panel, /\/api\/command\/plan/);
  assert.match(panel, /planConfirmation/);
  assert.match(panel, /data\.route === "plan"/);
  assert.match(panel, /pollForPlan\(data\.jobId\)/);
  // The pinned approval-confirmation flow in send() is untouched.
  assert.match(panel, /confirmation \? await handleConfirmationReply\(text\) : await routeMessage\(text\)/);
});

test("planner instructions forbid inventing website tasks from a service list", () => {
  const payload = buildPlannerPayload("Confirm the services we offer", CONTEXT) as { instructions: string };
  assert.match(payload.instructions, /Never invent website or publish tasks/);
  assert.match(payload.instructions, /qualifying a prospect's website is Sales work/);
});

// ---------------------------------------------------------------------------
// Fix item 6 (2026-12-02): the WordPress expansion is gated on the
// task's own website-change intent. The owner's command is business
// context — a page or service named only there must never resolve a
// page or trigger an expansion. Both regression shapes are the real
// 2026-12-01 incidents, caught then only by a human read.
// ---------------------------------------------------------------------------

const SITE_PAGES = [
  { id: 6, slug: "home", title: "Home" },
  { id: 101, slug: "contact", title: "Contact" },
  { id: 2081, slug: "hoa-websites", title: "HOA Websites" },
  { id: 2185, slug: "graphic-design", title: "Graphic Design" },
  { id: 2220, slug: "tired-of-ai-graphics", title: "Tired of AI?" },
];
const SITE_CONTEXT: PlannerContext = { projects: PROJECTS, agents: AGENTS, pages: SITE_PAGES };

test("incident 1: a Sales confirmation listing services expands into no publish task", () => {
  // 2026-12-01: this confirmation merely listed the services —
  // including "HOA websites" — and the plan came back with Engineer
  // tasks to publish the prospect list onto the live Graphic Design
  // page, because the page resolved out of the owner's command text.
  const command =
    "Confirm the prospect list and that the services we pitch are current: HOA websites, graphic design, and the 90-day marketing plan.";
  const rawPlan = {
    tasks: [
      {
        agent: "Sales",
        project: "Sky Mountain Graphics",
        title: "Confirm the prospect list for this week",
        instructions:
          "Confirm the qualified prospects and that the services we pitch are current: HOA websites, graphic design, and the 90-day marketing plan. Report back any corrections.",
      },
      {
        agent: "Sales",
        project: "Sky Mountain Graphics",
        title: "Confirm first-contact angles",
        instructions: "Confirm the first-contact angle for each prospect against the services we offer. Report anything that looks off.",
      },
    ],
  };
  const result = validatePlan(rawPlan, SITE_CONTEXT, command);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.tasks.length, 2);
  for (const task of result.tasks) {
    assert.equal(task.agentName, "Sales");
    assert.equal(task.pageId, null);
    assert.doesNotMatch(task.title, /page_id/);
    assert.doesNotMatch(task.instructions, /WordPress expansion/);
    assert.doesNotMatch(task.instructions, /Scope lock/);
  }
  // And nothing in the presented plan is flagged as a website publish.
  assert.doesNotMatch(formatPlanMessage(command, result.tasks), /WEBSITE PUBLISH/);
});

test("incident 2: a qualify task about website quality does not glue to the Contact page", () => {
  // 2026-12-01: the qualify command mentioned a contact page and the
  // plan came back attached to page_id 101 with the businesses
  // unnamed. Assessing a website is not changing it: no change verb,
  // no expansion, no page — even though "contact page" appears in
  // both the command and the task text.
  const command = "Qualify these four businesses — check their website quality and gaps, and whether each has a contact page.";
  const rawPlan = {
    tasks: [
      {
        agent: "Sales",
        project: "Sky Mountain Graphics",
        title: "Qualify the four prospect websites",
        instructions:
          "Assess each business's website quality and gaps: check whether the site loads, whether a contact page exists, and note the gaps in each site. Do not contact anyone.",
      },
    ],
  };
  const result = validatePlan(rawPlan, SITE_CONTEXT, command);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.tasks.length, 1);
  const task = result.tasks[0];
  assert.equal(task.agentName, "Sales");
  assert.equal(task.pageId, null);
  assert.doesNotMatch(task.instructions, /WordPress expansion/);
  assert.doesNotMatch(task.instructions, /Scope lock/);
});

test("positive control: a genuine page update still expands, and the plan flags it", () => {
  const command = "Please update the HOA page with the new maintenance pricing.";
  const rawPlan = {
    tasks: [
      {
        agent: "Engineer",
        project: "Sky Mountain Graphics",
        title: "Update the HOA Websites page pricing",
        instructions: "Update the maintenance pricing on the HOA Websites page to the new yearly figures.",
      },
    ],
  };
  const result = validatePlan(rawPlan, SITE_CONTEXT, command);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const task = result.tasks[0];
  assert.equal(task.pageId, 2081);
  assert.match(task.title, /\(page_id 2081\)/);
  assert.match(task.instructions, /WordPress expansion/);
  assert.match(task.instructions, /Scope lock/);
  // The presented plan flags the publish so it stands out pre-approval.
  assert.match(formatPlanMessage(command, result.tasks), /⚠ WEBSITE PUBLISH/);
});

test("the expansion gate never resolves a page from the owner's command text", async () => {
  const planner = await read("lib/planner.ts");
  assert.match(planner, /hasWebsiteChangeIntent\(text, page\)/);
  assert.match(planner, /resolvePlanPage\(text, context\.pages\)/);
  assert.doesNotMatch(planner, /resolvePlanPage\(`\$\{text\} \$\{command\}`/);
});

test("queued plan tasks keep the schedule heading as the default", async () => {
  const queue = await read("lib/ai/queue-task-run.ts");
  assert.match(queue, /instructionsHeading \?\? "Standing instructions for this scheduled task \(from the schedule that created it\):"/);
});
