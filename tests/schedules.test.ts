import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  bodyScheduleSecret,
  isScheduleDue,
  nextRunAfter,
  parseScheduleCadence,
  planScheduleFire,
  queryScheduleSecret,
  tickAuthStatus,
  type ScheduleCadence,
} from "../lib/schedules.ts";

const marketingCadence: ScheduleCadence = { daysOfWeek: [1, 3, 5], time: "09:00", timeZone: "America/New_York" };
const engineerCadence: ScheduleCadence = { daysOfWeek: [1], time: "08:00", timeZone: "America/New_York" };

test("cadence validation normalizes days and defaults the timezone", () => {
  const parsed = parseScheduleCadence({ days_of_week: [5, 1, 3, 1], time_of_day: "09:00" });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.cadence.daysOfWeek, [1, 3, 5]);
  assert.equal(parsed.cadence.timeZone, "America/New_York");
});

test("cadence validation rejects empty days, bad weekdays, bad times and bad timezones", () => {
  assert.equal(parseScheduleCadence({ days_of_week: [], time_of_day: "09:00" }).ok, false);
  assert.equal(parseScheduleCadence({ days_of_week: [7], time_of_day: "09:00" }).ok, false);
  assert.equal(parseScheduleCadence({ days_of_week: ["monday"], time_of_day: "09:00" }).ok, false);
  assert.equal(parseScheduleCadence({ days_of_week: [1], time_of_day: "9am" }).ok, false);
  assert.equal(parseScheduleCadence({ days_of_week: [1], time_of_day: "24:00" }).ok, false);
  assert.equal(parseScheduleCadence({ days_of_week: [1], time_of_day: "09:00", timezone: "Mars/Olympus" }).ok, false);
  assert.equal(parseScheduleCadence({ days_of_week: "1,3,5", time_of_day: "09:00" }).ok, false);
});

test("next run: later the same morning fires the same day (EST)", () => {
  // Monday 2026-12-07 08:00 EST = 13:00 UTC; the 09:00 slot is still ahead.
  const next = nextRunAfter(marketingCadence, new Date("2026-12-07T13:00:00Z"));
  assert.equal(next.toISOString(), "2026-12-07T14:00:00.000Z");
});

test("next run: exactly at the slot rolls to the next cadence day (strictly after)", () => {
  // Monday 09:00 EST sharp must not refire Monday; Wednesday is next.
  const next = nextRunAfter(marketingCadence, new Date("2026-12-07T14:00:00Z"));
  assert.equal(next.toISOString(), "2026-12-09T14:00:00.000Z");
});

test("next run: Friday after the slot wraps to Monday", () => {
  // Friday 2026-12-11 10:00 EST = 15:00 UTC → Monday 2026-12-14 09:00 EST.
  const next = nextRunAfter(marketingCadence, new Date("2026-12-11T15:00:00Z"));
  assert.equal(next.toISOString(), "2026-12-14T14:00:00.000Z");
});

test("next run: weekly Monday 08:00 schedule from Sunday", () => {
  // Sunday 2026-12-06 12:00 EST = 17:00 UTC → Monday 08:00 EST = 13:00 UTC.
  const next = nextRunAfter(engineerCadence, new Date("2026-12-06T17:00:00Z"));
  assert.equal(next.toISOString(), "2026-12-07T13:00:00.000Z");
});

test("next run: daylight saving shifts the UTC instant, not the wall clock", () => {
  // Monday 2026-07-06 08:00 EDT = 12:00 UTC → 09:00 EDT = 13:00 UTC.
  const summer = nextRunAfter(marketingCadence, new Date("2026-07-06T12:00:00Z"));
  assert.equal(summer.toISOString(), "2026-07-06T13:00:00.000Z");
  // Spring forward: Sunday 2026-03-08 09:00 is already EDT (13:00 UTC),
  // even though Saturday was EST.
  const sundayCadence: ScheduleCadence = { daysOfWeek: [0], time: "09:00", timeZone: "America/New_York" };
  const spring = nextRunAfter(sundayCadence, new Date("2026-03-07T17:00:00Z"));
  assert.equal(spring.toISOString(), "2026-03-08T13:00:00.000Z");
});

test("due-ness: enabled + next_run_at reached is due; disabled, unset or future is not", () => {
  const now = new Date("2026-12-07T14:00:00Z");
  assert.equal(isScheduleDue({ enabled: true, next_run_at: "2026-12-07T14:00:00Z" }, now), true);
  assert.equal(isScheduleDue({ enabled: true, next_run_at: "2026-12-07T13:59:59Z" }, now), true);
  assert.equal(isScheduleDue({ enabled: true, next_run_at: "2026-12-07T14:00:01Z" }, now), false);
  assert.equal(isScheduleDue({ enabled: false, next_run_at: "2026-12-07T13:00:00Z" }, now), false);
  assert.equal(isScheduleDue({ enabled: true, next_run_at: null }, now), false);
});

test("fire plan: a fresh schedule initializes instead of firing immediately", () => {
  const now = new Date("2026-12-07T14:00:00Z");
  assert.equal(planScheduleFire({ enabled: true, next_run_at: null }, false, now), "initialize");
});

test("fire plan: due with no open task fires; due with an open task skips", () => {
  const now = new Date("2026-12-07T14:00:00Z");
  const due = { enabled: true, next_run_at: "2026-12-07T14:00:00Z" };
  assert.equal(planScheduleFire(due, false, now), "fire");
  assert.equal(planScheduleFire(due, true, now), "skip_open_task");
});

test("fire plan: disabled or not-yet-due schedules do nothing", () => {
  const now = new Date("2026-12-07T14:00:00Z");
  assert.equal(planScheduleFire({ enabled: false, next_run_at: "2026-12-07T13:00:00Z" }, false, now), "not_due");
  assert.equal(planScheduleFire({ enabled: true, next_run_at: "2026-12-09T14:00:00Z" }, false, now), "not_due");
});

test("tick auth: unconfigured endpoint refuses everything", () => {
  assert.equal(tickAuthStatus("anything", undefined), "unconfigured");
  assert.equal(tickAuthStatus("anything", ""), "unconfigured");
  assert.equal(tickAuthStatus(null, undefined), "unconfigured");
});

test("tick auth: a wrong or missing secret is unauthorized (the route's 401)", () => {
  assert.equal(tickAuthStatus(null, "s3cret"), "unauthorized");
  assert.equal(tickAuthStatus("", "s3cret"), "unauthorized");
  assert.equal(tickAuthStatus("wr0ng!", "s3cret"), "unauthorized");
  assert.equal(tickAuthStatus("s3cret-but-longer", "s3cret"), "unauthorized");
  assert.equal(tickAuthStatus("s3cret", "s3cret"), "ok");
});

test("tick secret transports: body field and query parameter", () => {
  assert.equal(bodyScheduleSecret({ secret: "s3cret" }), "s3cret");
  assert.equal(bodyScheduleSecret({ secret: "" }), null);
  assert.equal(bodyScheduleSecret({ other: "x" }), null);
  assert.equal(bodyScheduleSecret(null), null);
  assert.equal(bodyScheduleSecret("s3cret"), null);
  assert.equal(queryScheduleSecret("https://example.com/api/schedules/tick?key=s3cret"), "s3cret");
  assert.equal(queryScheduleSecret("https://example.com/api/schedules/tick"), null);
  assert.equal(queryScheduleSecret("not a url"), null);
});

// The prompt builder cannot be imported by the test runner (router.ts
// uses an extensionless relative import), so — like the image-bridge and
// Lead Desk packs — these pin the wiring in source.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("playbook: the task prompt builder carries the agent's standing playbook", () => {
  const router = read("../lib/ai/router.ts");
  assert.match(router, /agent_playbook\?: string \| null/, "AgentTask must carry the playbook");
  assert.match(
    router,
    /task\.agent_playbook \? `Standing playbook \(the owner's standing brief for this role/,
    "buildTaskPrompt must add a Standing playbook section when a playbook is set",
  );
  assert.match(router, /task\.agent_playbook\.slice\(0, 3000\)/, "the playbook must be bounded in the prompt");
});

test("playbook: queued executions load the playbook from the agent row", () => {
  const queue = read("../lib/ai/queue-task-run.ts");
  assert.match(queue, /allowed_actions,playbook FROM agents/, "queueTaskExecution must select agents.playbook");
  assert.match(queue, /agent_playbook: agent\.playbook/, "the queued prompt must receive the playbook");
  assert.match(queue, /Standing instructions for this scheduled task/, "schedule instructions must be appended to the prompt");
});

test("playbook: manual dispatch paths also load the playbook", () => {
  for (const route of ["../app/api/agent-runs/route.ts", "../app/api/agent-runs/worker/route.ts"]) {
    assert.match(read(route), /a\.playbook AS agent_playbook/, `${route} must select the playbook into the task prompt`);
  }
});

test("schema: playbooks and schedules are seeded idempotently", () => {
  const schema = read("../db/schema.sql");
  assert.match(schema, /ALTER TABLE agents ADD COLUMN IF NOT EXISTS playbook TEXT/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS task_schedules/);
  assert.match(schema, /ALTER TABLE tasks ADD COLUMN IF NOT EXISTS schedule_id/);
  assert.match(schema, /LOWER\(name\)='marketing' AND playbook IS NULL/, "the Marketing playbook seeds only when unset");
  assert.match(schema, /LOWER\(name\)='engineer' AND playbook IS NULL/, "the Engineer playbook seeds only when unset");
  assert.match(schema, /'Draft Sky Mountain Graphics social posts for the coming week'/);
  assert.match(schema, /'Weekly Sky Mountain Graphics WordPress health check'/);
  assert.match(schema, /NOT EXISTS \(SELECT 1 FROM task_schedules s/, "schedule seeds must not duplicate on re-migration");
});

test("tick route: secret-guarded, proxy-allowlisted, creates tasks through the shared queue", () => {
  const route = read("../app/api/schedules/tick/route.ts");
  assert.match(route, /tickAuthStatus\(providedSecret, process\.env\.SCHEDULE_TICK_SECRET\)/);
  assert.match(route, /status: 401/, "a wrong secret must answer 401");
  assert.match(route, /queueTaskExecution\(client/, "scheduled tasks must queue through the shared execution path");
  assert.match(route, /source: "schedule"/);
  assert.match(route, /status IN \('todo','in_progress'\)/, "the duplicate check must look for still-open scheduled tasks");
  const proxy = read("../proxy.ts");
  assert.match(proxy, /"\/api\/schedules\/tick"/, "the proxy must allowlist the tick path like the lead intake");
});

test("tick route: also dispatches outbound email and sales follow-ups, each isolated", () => {
  const route = read("../app/api/schedules/tick/route.ts");
  assert.match(route, /import \{ processNextOutboundEmail \} from "@\/lib\/workflows\/outbound-email";/);
  assert.match(route, /import \{ dispatchDueSalesFollowups \} from "@\/lib\/workflows\/sales-followups";/);
  // Outbound dispatch is bounded (up to three messages per tick) and
  // both dispatches sit behind their own try/catch so a dispatch
  // failure can never fail the tick or block schedule processing.
  assert.match(route, /for \(let attempt = 0; attempt < 3; attempt \+= 1\) \{\s*\n\s*const processed = await processNextOutboundEmail\(\);/);
  assert.match(route, /\} catch \(error\) \{\s*\n\s*outboundError = error instanceof Error/);
  assert.match(route, /salesFollowupsCreated = await dispatchDueSalesFollowups\(\);/);
  assert.match(route, /\} catch \(error\) \{\s*\n\s*followupsError = error instanceof Error/);
  // The existing response fields stay, and the dispatch counts ride along.
  assert.match(route, /ok: true,\s*\n\s*processed: outcomes\.length,\s*\n\s*outcomes,/);
  assert.match(route, /outbound_processed: outboundProcessed,/);
  assert.match(route, /sales_followups_created: salesFollowupsCreated,/);
  assert.match(route, /outbound_error: outboundError/);
  assert.match(route, /followups_error: followupsError/);
});
