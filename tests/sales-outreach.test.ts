import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("Sales is granted email outreach in the schema, the seed, and the demo data", () => {
  const schema = read("../db/schema.sql");
  assert.match(schema, /UPDATE agents SET allowed_actions=allowed_actions \|\| '\["request_email_outreach"\]'::jsonb\s*WHERE LOWER\(name\)='sales' AND NOT \(allowed_actions \? 'request_email_outreach'\)/);
  assert.match(schema, /UPDATE agents SET memory_scope=memory_scope \|\| '\["sales"\]'::jsonb\s*WHERE LOWER\(name\)='sales' AND NOT \(memory_scope \? 'sales'\)/);
  const seed = read("../scripts/seed.mjs");
  assert.match(seed, /row\[0\] === "Sales" \? \["request_sales_lead", "request_email_outreach", "request_text_draft"\]/);
  assert.match(seed, /row\[0\] === "Sales" \? \["project", "tasks", "systems", "sales"\]/);
  const data = read("../lib/data.ts");
  assert.match(data, /name: "Sales"[\s\S]*?allowed_actions: \[[^\]]*"request_email_outreach"[^\]]*\]/);
});

test("create_sales_lead accepts an owner-directed prospect with public contact details", () => {
  const registry = read("../lib/ai/tool-registry.ts");
  const tool = registry.slice(registry.indexOf('actionType: "create_sales_lead"'), registry.indexOf('actionType: "send_email"'));
  // The proposal may carry the prospect's contact fields, and a present
  // contact_email must be a valid address or the proposal is rejected.
  assert.match(tool, /value\.contact_name/);
  assert.match(tool, /value\.contact_organization/);
  assert.match(tool, /value\.contact_email/);
  assert.match(tool, /contactEmail/);
  // The approval the owner sees names the prospect path and the address.
  assert.match(tool, /Add sales lead \(prospect\):/);
  assert.match(tool, /contact_email: value\.contactEmail/);
});

test("the prospect path creates or reuses the contact and opens the lead without a Gmail inquiry", () => {
  const registry = read("../lib/ai/tool-registry.ts");
  const tool = registry.slice(registry.indexOf('actionType: "create_sales_lead"'), registry.indexOf('actionType: "send_email"'));
  // Contact upsert keyed like the manual Sales path, with its own provenance.
  assert.match(tool, /`email:\$\{contactEmail\}`/);
  assert.match(tool, /'agent-prospect'/);
  assert.match(tool, /ON CONFLICT \(canonical_key\) DO UPDATE SET/);
  // An already-active lead for the contact is reused instead of duplicated.
  assert.match(tool, /stage IN \('new','qualified','proposal'\) ORDER BY updated_at DESC LIMIT 1/);
  // The lead records why it exists, and the event marks the prospect route.
  assert.match(tool, /'Owner-approved prospect outreach\.'/);
  assert.match(tool, /via: "prospect"/);
  // The Gmail-inquiry requirement still guards proposals with no contact.
  assert.match(tool, /Lead proposals must come from a linked Gmail sales inquiry for this project\./);
});

test("the prospect branch returns before the Gmail path's first-response queueing", () => {
  const registry = read("../lib/ai/tool-registry.ts");
  const tool = registry.slice(registry.indexOf('actionType: "create_sales_lead"'), registry.indexOf('actionType: "send_email"'));
  const prospectAt = tool.indexOf("'agent-prospect'");
  const gmailInsertAt = tool.indexOf("Owner-approved lead detected from Gmail.");
  const firstResponseAt = tool.indexOf("queueFirstResponse");
  assert.ok(prospectAt > -1 && gmailInsertAt > prospectAt, "prospect branch precedes the Gmail insert");
  assert.ok(firstResponseAt > gmailInsertAt, "first-response queueing stays on the Gmail path only");
});

test("recording accepts owner-directed sales proposals, not just Gmail workflow runs", () => {
  const actions = read("../lib/ai/actions.ts");
  // Owner direction is read from the run's source: a typed command or an
  // approved plan. Scheduled and autonomous runs never qualify.
  assert.match(actions, /const ownerDirected = run\.input\?\.source === "owner_command" \|\| run\.input\?\.source === "owner_plan";/);
  // A lead proposal records for a sales workflow, or for an owner-directed
  // run whose proposal carries a valid prospect email.
  assert.ok(actions.includes("((ownerDirected || scheduledRun) && /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(prospectEmail))"), "owner-directed prospect gate");
  // An email proposal records for the sales workflows or an owner-directed
  // run, with the grant, the sales scope and the postal address still required.
  assert.match(actions, /!\(workflowCategory === "sales" \|\| workflowCategory === "sales_followup" \|\| workflowCategory === "sales_outreach" \|\| ownerDirected\)/);
  assert.match(actions, /!run\.allowed_actions\.includes\("request_email_outreach"\)/);
  // An owner-directed send has no workflow context; the follow-up handling
  // must tolerate that instead of dereferencing an absent context.
  assert.match(actions, /const context = \(workflowContext && typeof workflowContext === "object" \? workflowContext : \{\}\) as Record<string, unknown>;/);
});

test("the DB worker mirrors both sales proposal types (command-bar runs never reach the app recorder)", () => {
  const worker = read("../scripts/agent-worker.mjs");
  // The mirror reads the run's origin and workflow context off the claimed
  // run, the same fields the app-side recorder gates on.
  assert.match(worker, /const ownerDirected = runSource === "owner_command" \|\| runSource === "owner_plan";/);
  assert.match(worker, /claimed\.input\?\.workflow_context/);
  // create_sales_lead: Sales + request_sales_lead, sales workflow or an
  // owner-directed prospect email, registry payload and label.
  assert.match(worker, /task\.agent_allowed_actions\.includes\("request_sales_lead"\)/);
  assert.match(worker, /'create_sales_lead',\$7,\$8::jsonb\)/);
  assert.match(worker, /Add sales lead \(prospect\):/);
  // send_email: outreach grant + sales memory scope + the worker's postal
  // address, then the same lead binding and outbound row as the app side.
  assert.match(worker, /task\.agent_allowed_actions\.includes\("request_email_outreach"\)/);
  assert.match(worker, /task\.agent_memory_scope\.includes\("sales"\)/);
  assert.match(worker, /process\.env\.COMPANYOS_POSTAL_ADDRESS/);
  assert.match(worker, /'send_email',\$7,\$8::jsonb\)/);
  assert.match(worker, /INSERT INTO outbound_messages \(approval_id,project_id,contact_id,channel,recipient,subject,body\)/);
  assert.match(worker, /DELETE FROM approvals WHERE id=\$1/);
});

test("queued runs load the agent's scoped memory so scope-gated types can be permitted", () => {
  const queue = read("../lib/ai/queue-task-run.ts");
  assert.match(queue, /import \{ loadAgentMemory \} from "@\/lib\/ai\/memory";/);
  assert.match(queue, /let memory: AgentMemory = await loadAgentMemory\(args\.projectId, agent\.memory_scope, args\.taskId\);/);
  // WordPress context and the brand kit still layer on top of the snapshot.
  assert.match(queue, /memory = \{ \.\.\.memory, wordpress \};/);
  assert.match(queue, /memory = \{ \.\.\.memory, brand_kit: brandKit \};/);
});

test("the router teaches the prospect fields and keeps send_email behind the outreach grant", () => {
  const router = read("../lib/ai/router.ts");
  assert.match(router, /includes\("request_email_outreach"\) && task\.agent_name\?\.toLowerCase\(\) === "sales" && Array\.isArray\(\(memory as AgentMemory\)\.sales_opportunities\) \? \["send_email"\]/);
  assert.match(router, /For an owner-directed prospect/);
  assert.match(router, /"contact_email":"prospect public email — only for an owner-directed prospect"/);
});

test("create_sales_lead carries the research angle into the approval payload", () => {
  const registry = read("../lib/ai/tool-registry.ts");
  const tool = registry.slice(registry.indexOf('actionType: "create_sales_lead"'), registry.indexOf('actionType: "send_email"'));
  assert.match(tool, /value\.outreach_angle/);
  assert.match(tool, /outreach_angle: value\.outreachAngle/);
  const router = read("../lib/ai/router.ts");
  assert.match(router, /"outreach_angle": the first-contact angle/);
});

test("an approved prospect lead queues its own first-outreach drafting task", () => {
  const registry = read("../lib/ai/tool-registry.ts");
  const tool = registry.slice(registry.indexOf('actionType: "create_sales_lead"'), registry.indexOf('actionType: "send_email"'));
  assert.match(tool, /Draft first outreach email for/);
  assert.match(tool, /prospect-outreach-workflow/);
  assert.match(tool, /category: "sales_outreach"/);
  assert.match(tool, /sales_outreach_draft_queue_failed/);
  // The generic follow-up sweep waits a week for prospect leads: the
  // first-outreach draft is queued immediately instead.
  assert.match(tool, /INTERVAL '7 days','Owner-approved prospect outreach\.'/);
});

test("sales_outreach runs may propose the outreach email in both recorders", () => {
  const actions = read("../lib/ai/actions.ts");
  assert.match(actions, /workflowCategory === "sales_outreach"/);
  const worker = read("../scripts/agent-worker.mjs");
  assert.match(worker, /workflowCategory === "sales_outreach"/);
  // The worker mirror builds the identical lead payload, angle included.
  assert.match(worker, /outreach_angle: outreachAngle/);
});

test("scheduled prospecting runs may record prospect leads in both recorders", () => {
  const actions = read("../lib/ai/actions.ts");
  assert.match(actions, /const scheduledRun = run\.input\?\.source === "schedule";/);
  assert.ok(actions.includes("((ownerDirected || scheduledRun) &&"), "app scheduled prospect gate");
  const worker = read("../scripts/agent-worker.mjs");
  assert.match(worker, /const scheduledRun = runSource === "schedule";/);
  assert.ok(worker.includes("((ownerDirected || scheduledRun) &&"), "worker scheduled prospect gate");
});
