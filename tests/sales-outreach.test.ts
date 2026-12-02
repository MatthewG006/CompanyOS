import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("Sales is granted email outreach in the schema, the seed, and the demo data", () => {
  const schema = read("../db/schema.sql");
  assert.match(schema, /UPDATE agents SET allowed_actions=allowed_actions \|\| '\["request_email_outreach"\]'::jsonb\s*WHERE LOWER\(name\)='sales' AND NOT \(allowed_actions \? 'request_email_outreach'\)/);
  assert.match(schema, /UPDATE agents SET memory_scope=memory_scope \|\| '\["sales"\]'::jsonb\s*WHERE LOWER\(name\)='sales' AND NOT \(memory_scope \? 'sales'\)/);
  const seed = read("../scripts/seed.mjs");
  assert.match(seed, /row\[0\] === "Sales" \? \["request_sales_lead", "request_email_outreach"\]/);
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

test("the router teaches the prospect fields and keeps send_email behind the outreach grant", () => {
  const router = read("../lib/ai/router.ts");
  assert.match(router, /includes\("request_email_outreach"\) && task\.agent_name\?\.toLowerCase\(\) === "sales" && Array\.isArray\(\(memory as AgentMemory\)\.sales_opportunities\) \? \["send_email"\]/);
  assert.match(router, /For an owner-directed prospect/);
  assert.match(router, /"contact_email":"prospect public email — only for an owner-directed prospect"/);
});
