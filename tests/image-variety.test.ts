import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// router.ts cannot be imported directly by the test runner (it uses an
// extensionless relative import), so — like the other prompt tests in
// this suite — these assert on the source that builds the prompt.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("content memory loads recent image history from both prompt sources", () => {
  const memory = read("../lib/ai/memory.ts");
  // generate_image prompts live only in approvals.payload — proposals
  // never write image_prompt onto the content item — so history must
  // read approvals, unioned with planner items' image_prompt.
  assert.match(memory, /action_type='generate_image'/);
  assert.match(memory, /payload->>'prompt'/);
  assert.match(memory, /UNION ALL/);
  assert.match(memory, /memory\.recent_image_history/);
  assert.match(memory, /ORDER BY created_at DESC LIMIT 30/);
  // Near-duplicates collapse so repeats already in history do not
  // crowd distinct concepts out of the 15 shown.
  assert.match(memory, /\.slice\(0, 15\)/);
});

test("unpublished content list keeps schedule fields and gains image_prompt", () => {
  const memory = read("../lib/ai/memory.ts");
  assert.match(memory, /ci\.id AS content_item_id/);
  assert.match(memory, /ci\.image_options/);
  assert.match(memory, /ci\.image_url/);
  assert.match(memory, /LEFT\(ci\.image_prompt,300\) AS image_prompt/);
  assert.match(memory, /ci\.status<>'published'/);
});

test("router renders image history in its own section outside the JSON slice", () => {
  const router = read("../lib/ai/router.ts");
  assert.match(router, /recent_image_history\?: Array<\{ prompt: string; status: string; created_at: string \}>/);
  assert.match(router, /Recent images already proposed or used for this project/);
  // Stripped from the 6,000-char JSON memory dump so it is stated once
  // and cannot be truncated away.
  assert.match(router, /recent_image_history: undefined/);
  assert.match(router, /imageHistorySection,\n\s+pageContentSection/);
});

test("generate_image instruction carries the anti-repeat variety rule", () => {
  const router = read("../lib/ai/router.ts");
  assert.match(router, /VARIETY RULE/);
  assert.match(router, /do not repeat the same scene, subject, setting, activity, or composition/);
  assert.match(router, /last 30 days, choose a different concept entirely/);
});

test("worker fallback prompt mirrors the variety rule", () => {
  const worker = read("../scripts/agent-worker.mjs");
  assert.match(worker, /VARIETY RULE: do not repeat the same scene/);
  assert.match(worker, /last 30 days, choose a different concept entirely/);
});
