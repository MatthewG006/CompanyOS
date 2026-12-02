import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("Sales is granted text drafts in the schema, the seed, and the demo data", () => {
  const schema = read("../db/schema.sql");
  assert.match(schema, /UPDATE agents SET allowed_actions=allowed_actions \|\| '\["request_text_draft"\]'::jsonb\s*WHERE LOWER\(name\)='sales' AND NOT \(allowed_actions \? 'request_text_draft'\)/);
  const seed = read("../scripts/seed.mjs");
  assert.match(seed, /row\[0\] === "Sales" \? \["request_sales_lead", "request_email_outreach", "request_text_draft"\]/);
  const data = read("../lib/data.ts");
  assert.match(data, /name: "Sales"[\s\S]*?allowed_actions: \[[^\]]*"request_text_draft"[^\]]*\]/);
});

test("draft_text_message is a copy-only, terminal proposal type", () => {
  const registry = read("../lib/ai/tool-registry.ts");
  const tool = registry.slice(registry.indexOf('actionType: "draft_text_message"'), registry.indexOf('actionType: "publish_wordpress_post"'));
  assert.match(tool, /permission: "request_text_draft"/);
  assert.match(tool, /copy only, never sent/);
  assert.match(tool, /text_draft_kept/);
  // Execution writes an event and nothing else: no outbound queue, no send.
  assert.doesNotMatch(tool, /outbound_messages|sendGoogleEmail/);
});

test("the router offers draft_text_message to Sales and teaches its use", () => {
  const router = read("../lib/ai/router.ts");
  assert.match(router, /includes\("request_text_draft"\) && task\.agent_name\?\.toLowerCase\(\) === "sales" \? \["draft_text_message"\]/);
  assert.match(router, /For draft_text_message: when a qualified prospect has a phone number but no public email/);
  // Owner-supplied prospect details are the research record: the agent
  // must not refuse a drafting task for lack of fresh public sources
  // (2026-12-02 refusal on the batch-1/2 phone-only prospects).
  assert.match(router, /those supplied details are the research record/);
  assert.match(router, /do not re-verify that no email exists/);
});

test("both recorders accept draft_text_message from the Sales agent only", () => {
  const actions = read("../lib/ai/actions.ts");
  assert.match(actions, /tool\.actionType === "draft_text_message" && run\.agent_name\?\.toLowerCase\(\) !== "sales"/);
  const worker = read("../scripts/agent-worker.mjs");
  assert.match(worker, /canDraftText/);
  assert.match(worker, /includes\("request_text_draft"\)/);
});

test("the approval card shows the draft with a copy button and a save-only approve", () => {
  const list = read("../components/ApprovalList.tsx");
  assert.match(list, /item\.action_type === "draft_text_message"/);
  assert.match(list, /Copy text/);
  assert.match(list, /Approve \+ save draft/);
  const route = read("../app/api/approvals/route.ts");
  assert.match(route, /text_draft_id/);
});
