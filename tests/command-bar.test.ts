import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildExplicitTaskDraft,
  buildInferredTaskDraft,
  findAgentByNameOrRole,
  isExplicitTaskCommand,
  isInferredWebsiteTaskCommand,
  matchProject,
  unmatchedExplicitAssignee,
  type CommandAgent,
  type CommandProject,
} from "../lib/command-bar.ts";

// Designer is deliberately listed before Engineer: auto-assignment must
// prefer Engineer deterministically, not by array order.
const projects: CommandProject[] = [
  { id: "p-cloud", name: "Sky Mountain Cloud", slug: "sky-mountain-cloud" },
  { id: "p-plants", name: "Plenty of Plants", slug: "plenty-of-plants" },
  { id: "p-graphics", name: "Sky Mountain Graphics", slug: "sky-mountain-graphics" },
];

const agents: CommandAgent[] = [
  { id: "a-designer", name: "Designer" },
  { id: "a-engineer", name: "Engineer" },
  { id: "a-sales", name: "Sales" },
];

test("explicit create mentioning a project creates a task for that project", () => {
  const draft = buildExplicitTaskDraft("Create task: Migrate the Sky Mountain Cloud Nextcloud instance", projects, agents);
  assert.ok(draft);
  assert.equal(draft.title, "Migrate the Sky Mountain Cloud Nextcloud instance");
  assert.equal(draft.project?.name, "Sky Mountain Cloud");
});

test("explicit create mentioning agent and finance topics still creates a task", () => {
  // The old routing answered this from the agents/finance info branches and
  // never created anything.
  const draft = buildExplicitTaskDraft("Create task: Reconcile the finance agent report", projects, agents);
  assert.ok(draft);
  assert.equal(draft.title, "Reconcile the finance agent report");
  assert.equal(draft.project, null);
});

test("explicit create with 'for <Agent>:' assigns that agent and strips the pattern", () => {
  const draft = buildExplicitTaskDraft("Create task for Engineer: Update landing page hero", projects, agents);
  assert.ok(draft);
  assert.equal(draft.agent?.name, "Engineer");
  assert.equal(draft.title, "Update landing page hero");
});

test("explicit detection covers the create/add/new/task prefixes and nothing else", () => {
  for (const command of ["Create task: X", "Add task: X", "New task: X", "Task: X", "Task X"]) {
    assert.equal(isExplicitTaskCommand(command), true, command);
  }
  for (const command of ["Please create a task", "Request a task", "Show tasks", "Tasks: X"]) {
    assert.equal(isExplicitTaskCommand(command), false, command);
  }
});

test("longest full project match wins when two project names appear", () => {
  // Cloud is listed first and appears last in the text; the old first-match
  // loop would have picked it. "Sky Mountain Graphics" is the longer match.
  const draft = buildExplicitTaskDraft(
    "Create task: Move the Sky Mountain Graphics assets into Sky Mountain Cloud storage",
    projects,
    agents,
  );
  assert.ok(draft);
  assert.equal(draft.project?.name, "Sky Mountain Graphics");
  assert.equal(matchProject("Sky Mountain Cloud versus Sky Mountain Graphics", projects)?.name, "Sky Mountain Graphics");
});

test("distinctive last-word match finds a project named only by that word", () => {
  const draft = buildExplicitTaskDraft("Create task: Update the Plants inventory page", projects, agents);
  assert.ok(draft);
  assert.equal(draft.project?.name, "Plenty of Plants");
});

test("landing-page task with no project falls back to Graphics", () => {
  const draft = buildExplicitTaskDraft("Create task: Build a landing page for the spring campaign", projects, agents);
  assert.ok(draft);
  assert.equal(draft.project?.name, "Sky Mountain Graphics");
});

test("inferred imperatives about the website produce a draft", () => {
  const landing = buildInferredTaskDraft("Update the landing page hero", projects, agents);
  assert.ok(landing);
  assert.equal(landing.title, "Update the landing page hero");
  assert.equal(landing.project?.name, "Sky Mountain Graphics");
  assert.equal(landing.agent?.name, "Engineer");

  const redesign = buildInferredTaskDraft("Redesign the website homepage", projects, agents);
  assert.ok(redesign);
  assert.equal(redesign.title, "Redesign the website homepage");
  assert.equal(redesign.project, null);
  // Designer is listed first in the fixture; Engineer must still win.
  assert.equal(redesign.agent?.name, "Engineer");
});

test("questions and info requests produce no task draft from either detector", () => {
  const infoCommands = [
    "How is our website doing?",
    "Please show me the website stats",
    "Request status of the website migration",
    "Show finance",
  ];
  for (const command of infoCommands) {
    assert.equal(isExplicitTaskCommand(command), false, command);
    assert.equal(isInferredWebsiteTaskCommand(command), false, command);
    assert.equal(buildExplicitTaskDraft(command, projects, agents), null, command);
    assert.equal(buildInferredTaskDraft(command, projects, agents), null, command);
  }
});

test("'please' and 'request' are never task triggers on their own", () => {
  assert.equal(buildExplicitTaskDraft("Please update the website", projects, agents), null);
  assert.equal(buildInferredTaskDraft("Please update the website", projects, agents), null);
  assert.equal(buildInferredTaskDraft("Request an update to the website", projects, agents), null);
});

test("explicit draft with an empty title is preserved for the route's help response", () => {
  const draft = buildExplicitTaskDraft("Create task:", projects, agents);
  assert.ok(draft);
  assert.equal(draft.title, "");
});

// Agents as the owner addresses them: by job title as often as by name.
// The agent NAMED "Sales" carries the role "Sales Manager" — the exact
// pairing behind the 2026-12-01 orphan tasks.
const titledAgents: CommandAgent[] = [
  { id: "a-engineer", name: "Engineer", role: "Software Engineer" },
  { id: "a-sales", name: "Sales", role: "Sales Manager" },
  { id: "a-marketing", name: "Marketing", role: "Marketing Manager" },
];

test("an assignee named by role resolves to the agent carrying that role", () => {
  // The live incident: "Create task for sales manager: …" matched no
  // agent and created orphan tasks that never ran.
  const draft = buildExplicitTaskDraft(
    "Create task for sales manager: Build local-business prospecting workflow",
    projects,
    titledAgents,
  );
  assert.ok(draft);
  assert.equal(draft.agent?.name, "Sales");
  assert.equal(draft.title, "Build local-business prospecting workflow");
  assert.equal(draft.unmatchedAssignee, null);
});

test("role matching is case-insensitive and name matching still wins first", () => {
  assert.equal(findAgentByNameOrRole("SALES MANAGER", titledAgents)?.name, "Sales");
  assert.equal(findAgentByNameOrRole("software engineer", titledAgents)?.name, "Engineer");
  assert.equal(findAgentByNameOrRole("Sales", titledAgents)?.name, "Sales");
  assert.equal(findAgentByNameOrRole("nobody", titledAgents), null);
});

test("an assignee matching no name or role is flagged, never silently unassigned", () => {
  const draft = buildExplicitTaskDraft("Create task for wizard: Do magic", projects, titledAgents);
  assert.ok(draft);
  assert.equal(draft.agent, null);
  assert.equal(draft.unmatchedAssignee, "wizard");
  assert.equal(unmatchedExplicitAssignee("Create task for wizard: Do magic", titledAgents), "wizard");
  assert.equal(unmatchedExplicitAssignee("Create task for Sales: Do outreach", titledAgents), null);
  assert.equal(unmatchedExplicitAssignee("Create task for sales manager: Do outreach", titledAgents), null);
  assert.equal(unmatchedExplicitAssignee("Create task: Do outreach", titledAgents), null);
});

test("an unmatched assignee suppresses the website auto-assignment too", () => {
  // The draft must not quietly become an Engineer task either: the
  // owner's named assignee could not be resolved, so nothing about
  // this draft is safe to create as-is.
  const draft = buildExplicitTaskDraft("Create task for wizard: Update the landing page", projects, titledAgents);
  assert.ok(draft);
  assert.equal(draft.agent, null);
  assert.equal(draft.unmatchedAssignee, "wizard");
});

test("an explicit command naming a business attaches that project", () => {
  const draft = buildExplicitTaskDraft(
    "Create task for Sales: Build local-business prospecting workflow for Sky Mountain Graphics",
    projects,
    titledAgents,
  );
  assert.ok(draft);
  assert.equal(draft.agent?.name, "Sales");
  assert.equal(draft.project?.name, "Sky Mountain Graphics");
  assert.equal(draft.title, "Build local-business prospecting workflow for Sky Mountain Graphics");
});

test("project resolution in the explicit path also matches slug words and the distinctive name word", () => {
  const bySlug = buildExplicitTaskDraft("Create task: Back up the sky mountain cloud instance", projects, titledAgents);
  assert.equal(bySlug?.project?.name, "Sky Mountain Cloud");
  const byDistinctive = buildExplicitTaskDraft("Create task: Photograph new plants for the Plants catalog", projects, titledAgents);
  assert.equal(byDistinctive?.project?.name, "Plenty of Plants");
});

// ---------------------------------------------------------------------------
// The bare "for <agent>" form (no colon). Live orphans, 2026-12-08: both
// commands below created tasks titled "for sales research …" with no
// assignee, because the parser only read an assignee from the colon form.
// ---------------------------------------------------------------------------

test("no-colon 'for <agent>' assigns the agent and keeps only the work as the title", () => {
  const lower = buildExplicitTaskDraft("create task for sales research email Outreach that converts", projects, titledAgents);
  assert.ok(lower);
  assert.equal(lower.agent?.name, "Sales");
  assert.equal(lower.title, "research email Outreach that converts");
  assert.equal(lower.unmatchedAssignee, null);

  const cold = buildExplicitTaskDraft(
    "Create task for sales research cold email outreach that converts",
    projects,
    titledAgents,
  );
  assert.ok(cold);
  assert.equal(cold.agent?.name, "Sales");
  assert.equal(cold.title, "research cold email outreach that converts");
  assert.equal(cold.unmatchedAssignee, null);
});

test("no-colon assignees resolve by role too, longest match first", () => {
  const draft = buildExplicitTaskDraft("Create task for sales manager build the prospecting workflow", projects, titledAgents);
  assert.ok(draft);
  assert.equal(draft.agent?.name, "Sales");
  assert.equal(draft.title, "build the prospecting workflow");
  assert.equal(draft.unmatchedAssignee, null);
});

test("'create a task for <agent> to …' is an explicit command and strips the infinitive 'to'", () => {
  // The third 2026-12-08 attempt: this shape used to miss the task
  // prefixes entirely and was answered by the email info branch.
  const command = "create a task for sales to research email Outreach that converts";
  assert.equal(isExplicitTaskCommand(command), true);
  const draft = buildExplicitTaskDraft(command, projects, titledAgents);
  assert.ok(draft);
  assert.equal(draft.agent?.name, "Sales");
  assert.equal(draft.title, "research email Outreach that converts");
  assert.equal(draft.unmatchedAssignee, null);
  assert.equal(unmatchedExplicitAssignee(command, titledAgents), null);
});

test("bare 'create a task to …' stays the planner's natural-language form, not an explicit command", () => {
  // The planner's acceptance command opens this way (lib/planner.ts);
  // making it rule-based would create it immediately with a mangled
  // title instead of expanding it into a plan for approval.
  assert.equal(isExplicitTaskCommand("create a task to edit the WordPress website"), false);
  assert.equal(buildExplicitTaskDraft("create a task to edit the WordPress website", projects, titledAgents), null);
});

test("a no-colon assignee that opens like an agent but resolves to none is flagged, not orphaned", () => {
  const command = "Create task for software enginer rebuild the deploy pipeline";
  const draft = buildExplicitTaskDraft(command, projects, titledAgents);
  assert.ok(draft);
  assert.equal(draft.agent, null);
  assert.equal(draft.unmatchedAssignee, "software");
  assert.equal(unmatchedExplicitAssignee(command, titledAgents), "software");
});

test("a leading 'for …' that names no agent stays part of the title", () => {
  const draft = buildExplicitTaskDraft("Create task for the website redesign", projects, titledAgents);
  assert.ok(draft);
  assert.equal(draft.unmatchedAssignee, null);
  assert.equal(draft.title, "for the website redesign");
  // Website auto-assignment still applies, exactly as before.
  assert.equal(draft.agent?.name, "Engineer");
});
