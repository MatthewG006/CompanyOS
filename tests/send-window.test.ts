import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { nextSendWindowStart } from "../lib/workflows/send-window.ts";

// December 2026 is EST (UTC-5): 8:00 AM ET = 13:00Z, noon ET = 17:00Z.
// Mon Dec 21, Tue Dec 22, Wed Dec 23, Thu Dec 24, Fri Dec 25, Sat Dec 26.

test("follow-up approved inside a weekday window sends immediately", () => {
  const now = new Date("2026-12-21T15:30:00Z"); // Mon 10:30 AM ET
  assert.equal(nextSendWindowStart(now, false).getTime(), now.getTime());
});

test("follow-up approved before 8 AM holds to 8 AM the same weekday", () => {
  assert.equal(
    nextSendWindowStart(new Date("2026-12-21T11:00:00Z"), false).toISOString(),
    "2026-12-21T13:00:00.000Z", // Mon 8:00 AM ET
  );
});

test("follow-up approved after noon holds to next weekday 8 AM", () => {
  assert.equal(
    nextSendWindowStart(new Date("2026-12-21T18:00:00Z"), false).toISOString(),
    "2026-12-22T13:00:00.000Z", // Tue 8:00 AM ET
  );
  // Exactly noon is outside the window.
  assert.equal(
    nextSendWindowStart(new Date("2026-12-21T17:00:00Z"), false).toISOString(),
    "2026-12-22T13:00:00.000Z",
  );
});

test("follow-up approved on the weekend holds to Monday 8 AM", () => {
  assert.equal(
    nextSendWindowStart(new Date("2026-12-26T15:00:00Z"), false).toISOString(), // Sat 10 AM ET
    "2026-12-28T13:00:00.000Z", // Mon 8:00 AM ET
  );
  assert.equal(
    nextSendWindowStart(new Date("2026-12-25T20:00:00Z"), false).toISOString(), // Fri 3 PM ET
    "2026-12-28T13:00:00.000Z",
  );
});

test("first touch approved inside a Wed/Thu window sends immediately", () => {
  const wed = new Date("2026-12-23T14:00:00Z"); // Wed 9:00 AM ET
  assert.equal(nextSendWindowStart(wed, true).getTime(), wed.getTime());
  const thu = new Date("2026-12-24T16:59:00Z"); // Thu 11:59 AM ET
  assert.equal(nextSendWindowStart(thu, true).getTime(), thu.getTime());
});

test("first touch approved Mon/Tue holds to Wednesday 8 AM", () => {
  assert.equal(
    nextSendWindowStart(new Date("2026-12-21T15:30:00Z"), true).toISOString(), // Mon 10:30 AM ET
    "2026-12-23T13:00:00.000Z", // Wed 8:00 AM ET
  );
  assert.equal(
    nextSendWindowStart(new Date("2026-12-22T20:00:00Z"), true).toISOString(), // Tue 3 PM ET
    "2026-12-23T13:00:00.000Z",
  );
});

test("first touch approved Wed after noon holds to Thursday, Thu after noon to next Wednesday", () => {
  assert.equal(
    nextSendWindowStart(new Date("2026-12-23T18:00:00Z"), true).toISOString(), // Wed 1 PM ET
    "2026-12-24T13:00:00.000Z", // Thu 8:00 AM ET
  );
  assert.equal(
    nextSendWindowStart(new Date("2026-12-24T18:00:00Z"), true).toISOString(), // Thu 1 PM ET
    "2026-12-30T13:00:00.000Z", // next Wed 8:00 AM ET
  );
});

test("first touch approved Fri/weekend holds to Wednesday 8 AM", () => {
  assert.equal(
    nextSendWindowStart(new Date("2026-12-25T14:00:00Z"), true).toISOString(), // Fri 9 AM ET
    "2026-12-30T13:00:00.000Z",
  );
  assert.equal(
    nextSendWindowStart(new Date("2026-12-26T15:00:00Z"), true).toISOString(), // Sat 10 AM ET
    "2026-12-30T13:00:00.000Z",
  );
});

test("first touch approved Wed before 8 AM holds to 8 AM that Wednesday", () => {
  assert.equal(
    nextSendWindowStart(new Date("2026-12-23T10:00:00Z"), true).toISOString(), // Wed 5 AM ET
    "2026-12-23T13:00:00.000Z",
  );
});

test("DST spring-forward: Friday afternoon hold lands Monday 8 AM EDT", () => {
  // DST starts Sun Mar 8, 2026. Fri Mar 6 1 PM EST = 18:00Z;
  // Mon Mar 9 8 AM EDT (UTC-4) = 12:00Z.
  assert.equal(
    nextSendWindowStart(new Date("2026-03-06T18:00:00Z"), false).toISOString(),
    "2026-03-09T12:00:00.000Z",
  );
});

test("DST fall-back: Friday afternoon hold lands Monday 8 AM EST", () => {
  // DST ends Sun Nov 1, 2026. Fri Oct 30 1 PM EDT = 17:00Z;
  // Mon Nov 2 8 AM EST (UTC-5) = 13:00Z.
  assert.equal(
    nextSendWindowStart(new Date("2026-10-30T17:00:00Z"), false).toISOString(),
    "2026-11-02T13:00:00.000Z",
  );
});

test("summer window is EDT: 8 AM ET = 12:00Z", () => {
  // Mon Jul 6, 2026 7 AM EDT = 11:00Z -> same day 8 AM EDT = 12:00Z.
  assert.equal(
    nextSendWindowStart(new Date("2026-07-06T11:00:00Z"), false).toISOString(),
    "2026-07-06T12:00:00.000Z",
  );
});

test("approval queues into next_attempt_at and the dispatcher only claims due rows", () => {
  const approvals = readFileSync(
    new URL("../app/api/approvals/route.ts", import.meta.url),
    "utf8",
  );
  assert.match(approvals, /nextSendWindowStart\(new Date\(\), emailFirstTouch\)/);
  assert.match(approvals, /next_attempt_at=\$2/);
  assert.doesNotMatch(approvals, /next_attempt_at=NOW\(\)/);
  const dispatch = readFileSync(
    new URL("../lib/workflows/outbound-email.ts", import.meta.url),
    "utf8",
  );
  assert.match(dispatch, /status='queued' AND attempt_count < 5 AND next_attempt_at <= NOW\(\)/);
});
