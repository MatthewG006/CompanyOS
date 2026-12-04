import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("hand-scheduling in the planner sets the publish timestamp the dispatcher reads", () => {
  const route = read("../app/api/content/route.ts");
  // 12:30 PM America/New_York on the scheduled date, computed by
  // PostgreSQL so DST is handled by the database.
  assert.match(route, /scheduled_at=\(\$\$\{values\.length\}::date \+ TIME '12:30:00'\) AT TIME ZONE 'America\/New_York'/);
  assert.match(route, /setScheduledAt\(nextStatus === "scheduled" \? effectiveDate : null\)/);
});

test("leaving the scheduled status clears the publish timestamp", () => {
  const route = read("../app/api/content/route.ts");
  assert.match(route, /sets\.push\("scheduled_at=NULL"\)/);
  // Changing only the date on an already-scheduled item re-times it.
  assert.match(route, /current\.rows\[0\]\.status === "scheduled"/);
  assert.match(route, /setScheduledAt\(dateOrNull\(body\.scheduled_for\)\)/);
});

test("the planner tells the owner when a hand-scheduled post will publish", () => {
  const panel = read("../app/planner/ContentItemPanel.tsx");
  assert.match(panel, /It will publish at 12:30 PM ET on that date\./);
});
