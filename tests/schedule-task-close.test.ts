import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the worker closes a run's task when the run finishes", () => {
  const worker = read("../scripts/agent-worker.mjs");
  assert.match(worker, /async function closeTaskForFinishedRun\(pool, taskId\)/);
  // Only open tasks are closed; a task already resolved by hand is untouched.
  assert.match(
    worker,
    /UPDATE tasks SET status='completed',updated_at=NOW\(\) WHERE id=\$1 AND status IN \('todo','in_progress'\)/,
  );
});

test("every terminal run update in the worker is paired with a task close", () => {
  const worker = read("../scripts/agent-worker.mjs");
  // Terminal writes: image completed/failed, worker-repair finish, the
  // could-not-start failure, and Codex completed/failed. The lease-expired
  // sweep closes tasks inside its own statement (pinned separately below).
  const terminalUpdates = worker.match(/UPDATE agent_runs SET[^"]*status='(?:completed|failed)'/g) ?? [];
  assert.ok(terminalUpdates.length >= 4, `expected at least 4 direct terminal updates, saw ${terminalUpdates.length}`);
  const closes = worker.match(/await closeTaskForFinishedRun\(pool, (?:task\.id|claimed\.task_id)\)/g) ?? [];
  assert.ok(closes.length >= 6, `expected at least 6 task-close call sites, saw ${closes.length}`);
  // The repair finish() helper is shared by every repair action, so its one
  // call site covers all completed/failed repair outcomes.
  const repair = worker.slice(worker.indexOf("async function executeWorkerRepairRun"));
  assert.match(repair, /await closeTaskForFinishedRun\(pool, task\.id\)/);
  const image = worker.slice(worker.indexOf("async function executeImageGenerationRun"), worker.indexOf("async function executeWorkerRepairRun"));
  assert.equal((image.match(/await closeTaskForFinishedRun\(pool, task\.id\)/g) ?? []).length, 2);
});

test("the lease-expired sweep closes the expired runs' tasks in the same statement", () => {
  const worker = read("../scripts/agent-worker.mjs");
  assert.match(worker, /RETURNING id, task_id/);
  assert.match(
    worker,
    /closed AS \(\s*UPDATE tasks SET status='completed',updated_at=NOW\(\)\s*WHERE id IN \(SELECT task_id FROM expired\) AND status IN \('todo','in_progress'\)\s*\)/,
  );
});

test("the tick skips a schedule only while its task is still open", () => {
  const tick = read("../app/api/schedules/tick/route.ts");
  assert.match(tick, /SELECT id FROM tasks WHERE schedule_id=\$1 AND status IN \('todo','in_progress'\)/);
  assert.match(tick, /skipped_open_task/);
  // Paired with the worker closing the task at run finalization, a finished
  // run leaves no open task behind, so the next due tick fires instead of
  // skipping forever.
});
