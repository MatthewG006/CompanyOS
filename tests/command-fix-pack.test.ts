// Command fix pack tests (2026-12-01 live diagnoses).
//
// Three failure modes from one morning, pinned so they cannot return:
//   - dropped proposals: the Sales agent's proposals for a
//     project-less task vanished with no trace (recordAgentProposals
//     returned 0 silently). They must surface as one high-priority
//     attention item per run, with the reason and the proposal list;
//   - stranded plans: finished planner jobs expired server-side while
//     their command_plans rows sat in "planning", because only the
//     browser poll finalized them. A server-side sweep must exist and
//     be wired into both the command route and the plan pickup;
//   - missing brand facts: queued agent runs never loaded the project
//     brand kit, so agents asked the owner for services / service
//     area the kit already holds. The kit must load at queue time and
//     render as its own bounded prompt section.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { PoolClient } from "pg";
import { formatBrandKitSection, loadProjectBrandKit } from "../lib/ai/brand-kit-context.ts";
import {
  describeDroppedProposals,
  droppedProposalsReason,
  type ProposalDropRun,
  recordDroppedProposals,
} from "../lib/ai/proposal-drops.ts";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFile(new URL(path, root), "utf8");

// ---------------------------------------------------------------------------
// Dropped proposals surface instead of vanishing
// ---------------------------------------------------------------------------

const projectlessRun: ProposalDropRun = {
  agent_id: "agent-sales",
  agent_name: "Sales",
  project_id: null,
  task_title: "Build local-business prospecting workflow",
  allowed_actions: ["request_task_creation"],
};

const proposals = [
  { type: "create_task", title: "Build local-business prospecting workflow" },
  { type: "create_sales_lead", title: "Inbound inquiry from a bakery" },
];

test("the drop reason names the actual cause, in recorder check order", () => {
  assert.match(droppedProposalsReason(null), /run record/);
  assert.match(droppedProposalsReason({ ...projectlessRun, agent_id: null }), /no agent/);
  assert.match(droppedProposalsReason(projectlessRun), /no project \(Company-wide\)/);
  assert.match(
    droppedProposalsReason({ ...projectlessRun, project_id: "p-graphics", allowed_actions: null }),
    /allowed actions are not configured/,
  );
});

test("the drop description carries the reason and every proposal's type and title", () => {
  const { title, description } = describeDroppedProposals(projectlessRun, proposals, "run-123");
  assert.equal(title, "Agent proposals dropped: Build local-business prospecting workflow");
  assert.match(description, /Sales proposed 2 action\(s\)/);
  assert.match(description, /no project \(Company-wide\)/);
  assert.match(description, /1\. create_task: Build local-business prospecting workflow/);
  assert.match(description, /2\. create_sales_lead: Inbound inquiry from a bakery/);
  assert.match(description, /Run: run-123/);
});

function fakeAttentionClient(existingOpen: Array<{ id: string }> = []) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    calls,
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id FROM attention_items"))
        return { rows: existingOpen, rowCount: existingOpen.length };
      return { rows: [], rowCount: 1 };
    },
  };
  return client as unknown as PoolClient & { calls: typeof calls };
}

test("a dropped run records exactly one high-priority attention item", async () => {
  const client = fakeAttentionClient();
  const inserted = await recordDroppedProposals(client, "run-123", projectlessRun, proposals);
  assert.equal(inserted, true);
  const inserts = client.calls.filter((call) => call.sql.includes("INSERT INTO attention_items"));
  assert.equal(inserts.length, 1);
  assert.match(inserts[0].sql, /'agent_proposals_dropped','high'/);
  assert.equal(
    inserts[0].params[0],
    "Agent proposals dropped: Build local-business prospecting workflow",
  );
  assert.equal(inserts[0].params[2], null); // the missing project is the point
});

test("a second drop for the same open item dedupes instead of spamming the queue", async () => {
  const client = fakeAttentionClient([{ id: "att-1" }]);
  const inserted = await recordDroppedProposals(client, "run-456", projectlessRun, proposals);
  assert.equal(inserted, false);
  assert.equal(
    client.calls.filter((call) => call.sql.includes("INSERT INTO attention_items")).length,
    0,
  );
});

test("no proposals means no attention item", async () => {
  const client = fakeAttentionClient();
  assert.equal(await recordDroppedProposals(client, "run-789", projectlessRun, []), false);
  assert.equal(client.calls.length, 0);
});

test("the recorder wires the surfacing into its early return — the silent return is gone", async () => {
  const actions = await read("lib/ai/actions.ts");
  assert.match(actions, /recordDroppedProposals\(client, runId, run, proposals\)/);
  assert.doesNotMatch(actions, /!Array\.isArray\(run\.allowed_actions\)\) return 0;/);
});

// ---------------------------------------------------------------------------
// Server-side planner completion (the sweep)
// ---------------------------------------------------------------------------

test("the sweep finalizes planning rows through the same validate + store path as the poll", async () => {
  const integration = await read("lib/integrations/planner.ts");
  assert.match(integration, /export async function sweepPlanningPlans/);
  assert.match(integration, /status='planning' AND job_id IS NOT NULL/);
  assert.match(integration, /validatePlan\(job\.plan, context, row\.command\)/);
  assert.match(integration, /storeValidatedPlan\(client, row, validation\.tasks\)/);
  assert.match(integration, /markPlanInvalid\(client, row\)/);
  // Still exactly one task insert in the integration: the sweep stores
  // plans, it never creates tasks — creation stays in decidePlan.
  assert.equal((integration.match(/INSERT INTO tasks/g) ?? []).length, 1);
});

test("both the command route and the plan pickup run the sweep, guarded", async () => {
  const [commandRoute, planRoute] = await Promise.all([
    read("app/api/command/route.ts"),
    read("app/api/command/plan/route.ts"),
  ]);
  assert.match(
    commandRoute,
    /sweepPlanningPlans\(client, \(\) => buildPlannerContext\(data\.projects, data\.agents\)\)/,
  );
  assert.match(
    planRoute,
    /sweepPlanningPlans\(client, \(\) => buildPlannerContext\(data\.projects, data\.agents\)\)/,
  );
});

test("the command route refuses to create a task for an unmatched assignee", async () => {
  const commandRoute = await read("app/api/command/route.ts");
  assert.match(commandRoute, /draft\.unmatchedAssignee/);
  assert.match(commandRoute, /task-create-unmatched-agent/);
  assert.match(commandRoute, /no task was created/);
});

// ---------------------------------------------------------------------------
// Brand kit in agent run context
// ---------------------------------------------------------------------------

const fullKit = {
  website_url: "https://www.skymountaingraphics.com",
  logo_url: "https://example.com/logo.png",
  colors: ["#45A9BF", "#235459"],
  fonts: ["Montserrat"],
  phone: "(786) 353-5194",
  service_area: "Homestead and Miami-Dade",
  services: ["Web design", "HOA websites", "Graphic design"],
  instagram_username: "skymountaingraphics",
  tagline: "The peak of creativity",
};

test("the brand kit section renders the business's facts, bounded", () => {
  const section = formatBrandKitSection(fullKit);
  assert.match(section, /Project brand kit/);
  assert.match(section, /Services: Web design, HOA websites, Graphic design/);
  assert.match(section, /Service area: Homestead and Miami-Dade/);
  assert.match(section, /Tagline: The peak of creativity/);
  assert.match(section, /Brand colors: #45A9BF, #235459/);
  assert.match(section, /Instagram: @skymountaingraphics/);
  assert.ok(section.length <= 2000);
});

test("a missing or empty kit renders no section", () => {
  assert.equal(formatBrandKitSection(null), "");
  assert.equal(formatBrandKitSection(undefined), "");
  assert.equal(formatBrandKitSection({}), "");
  assert.equal(formatBrandKitSection({ services: [], service_area: "  ", tagline: "" }), "");
  assert.equal(formatBrandKitSection(["not", "a", "kit"]), "");
});

test("the kit loader returns the row, tolerates a missing table, and skips project-less tasks", async () => {
  const rowClient = {
    async query() {
      return { rows: [fullKit], rowCount: 1 };
    },
  } as unknown as Pick<PoolClient, "query">;
  assert.deepEqual(await loadProjectBrandKit(rowClient, "p-graphics"), fullKit);

  const brokenClient = {
    async query() {
      throw new Error('relation "brand_kits" does not exist');
    },
  } as unknown as Pick<PoolClient, "query">;
  assert.equal(await loadProjectBrandKit(brokenClient, "p-graphics"), null);

  let queried = false;
  const spyClient = {
    async query() {
      queried = true;
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pick<PoolClient, "query">;
  assert.equal(await loadProjectBrandKit(spyClient, null), null);
  assert.equal(queried, false);
});

test("queued runs load the kit and the prompt renders it as its own section", async () => {
  const [queue, router] = await Promise.all([
    read("lib/ai/queue-task-run.ts"),
    read("lib/ai/router.ts"),
  ]);
  assert.match(queue, /loadProjectBrandKit\(client, args\.projectId\)/);
  assert.match(queue, /brand_kit: brandKit/);
  assert.match(router, /formatBrandKitSection\(\(memory as AgentMemory\)\.brand_kit\)/);
  assert.match(router, /brandKitSection,/);
});
