import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("Marketing is granted content scheduling in the schema, the seed, and the demo data", () => {
  const schema = read("../db/schema.sql");
  assert.match(schema, /\|\| '\["request_content_schedule"\]'::jsonb\s*WHERE LOWER\(name\)='marketing' AND NOT \(COALESCE\(allowed_actions,'\[\]'::jsonb\) \? 'request_content_schedule'\)/);
  assert.match(schema, /memory_scope \|\| '\["content"\]'::jsonb\s*WHERE LOWER\(name\)='marketing' AND NOT \(memory_scope \? 'content'\)/);
  const seed = read("../scripts/seed.mjs");
  assert.match(seed, /row\[0\] === "Marketing" \? \["request_content_item", "request_content_schedule"\]/);
  assert.match(seed, /row\[0\] === "Marketing" \? \["project", "tasks", "systems", "content"\]/);
  const data = read("../lib/data.ts");
  assert.match(data, /name: "Marketing"[\s\S]*?allowed_actions: \[[^\]]*"request_content_schedule"[^\]]*\]/);
});

test("the scheduled_at column exists for the exact approved posting time", () => {
  const schema = read("../db/schema.sql");
  assert.match(schema, /ALTER TABLE content_items ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ/);
});

test("schedule_content_item is an approval-gated proposal type in the registry", () => {
  const registry = read("../lib/ai/tool-registry.ts");
  const tool = registry.slice(registry.indexOf('actionType: "schedule_content_item"'), registry.indexOf("const registry = new Map"));
  assert.match(tool, /permission: "request_content_schedule"/);
  // Execution re-validates everything the owner approved: the item must
  // exist in the project, must not already be published, and the approved
  // image must be one of the item's own generated images.
  assert.match(tool, /status === "published"/);
  assert.match(tool, /options\.includes\(imageUrl\)/);
  assert.match(tool, /status='scheduled'/);
  assert.match(tool, /content_item_scheduled/);
  // A malformed content item id invalidates the proposal outright.
  assert.match(tool, /!contentItemId\) return null/);
});

test("the router offers schedule_content_item to Marketing with content memory and teaches its use", () => {
  const router = read("../lib/ai/router.ts");
  assert.match(router, /includes\("request_content_schedule"\) && task\.agent_name\?\.toLowerCase\(\) === "marketing" && Array\.isArray\(\(memory as AgentMemory\)\.content_items\) \? \["schedule_content_item"\]/);
  assert.match(router, /For schedule_content_item: propose it only for a content item listed in content_items that already has generated images/);
  assert.match(router, /sufficient grounds to propose its schedule/);
});

test("the content memory scope loads unscheduled planner items with their image options", () => {
  const memory = read("../lib/ai/memory.ts");
  assert.match(memory, /"content"/);
  assert.match(memory, /scopes\.has\("content"\)/);
  assert.match(memory, /ci\.image_options/);
  assert.match(memory, /ci\.status<>'published'/);
});

test("both recorders accept schedule_content_item from the Marketing agent only", () => {
  const actions = read("../lib/ai/actions.ts");
  assert.match(actions, /tool\.actionType === "schedule_content_item" && run\.agent_name\?\.toLowerCase\(\) !== "marketing"/);
  const worker = read("../scripts/agent-worker.mjs");
  assert.match(worker, /canScheduleContent/);
  assert.match(worker, /includes\("request_content_schedule"\)/);
  assert.match(worker, /'schedule_content_item'/);
});

test("the agents API allow-list includes the new permission", () => {
  const route = read("../app/api/agents/route.ts");
  assert.match(route, /"request_content_schedule"/);
});
