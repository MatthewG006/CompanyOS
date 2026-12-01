import { timingSafeEqual } from "node:crypto";

/**
 * Agent task schedules: the pure half of the scheduler.
 *
 * A schedule is a standing order — "Marketing drafts social posts for
 * Sky Mountain Graphics every Mon/Wed/Fri at 09:00 America/New_York" —
 * stored in `task_schedules`. A tick (POST /api/schedules/tick, driven by
 * the agent worker) turns each due schedule into a normal task through
 * the same creation path the CommandBar uses, so worker execution,
 * retries, proposals and owner approvals behave exactly as they do for
 * a hand-typed command. These helpers own the cadence math, the fire /
 * skip decision and the tick's shared-secret check, so the route handler
 * itself only does database work. Nothing here logs or returns the
 * secret.
 */

export const SCHEDULE_SECRET_HEADER = "x-schedule-secret";
export const SCHEDULE_SECRET_FIELD = "secret";
export const SCHEDULE_SECRET_PARAM = "key";
export const DEFAULT_SCHEDULE_TIMEZONE = "America/New_York";

/** Weekday numbers follow Date#getDay: 0 = Sunday … 6 = Saturday. */
export type ScheduleCadence = {
  daysOfWeek: number[];
  /** Local wall-clock time, "HH:MM" 24-hour. */
  time: string;
  timeZone: string;
};

export type ScheduleCadenceParse = { ok: true; cadence: ScheduleCadence } | { ok: false; error: string };

const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Validate and normalize a cadence coming from a database row or a request. */
export function parseScheduleCadence(input: {
  days_of_week?: unknown;
  time_of_day?: unknown;
  timezone?: unknown;
}): ScheduleCadenceParse {
  const days = input.days_of_week;
  if (!Array.isArray(days) || days.length === 0) {
    return { ok: false, error: "days_of_week must be a non-empty array of weekday numbers (0=Sunday … 6=Saturday)." };
  }
  const normalizedDays = [...new Set(days.map((day) => Number(day)))].sort((a, b) => a - b);
  if (normalizedDays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) {
    return { ok: false, error: "days_of_week entries must be integers between 0 (Sunday) and 6 (Saturday)." };
  }
  const time = typeof input.time_of_day === "string" ? input.time_of_day : "";
  if (!timePattern.test(time)) {
    return { ok: false, error: "time_of_day must be a 24-hour HH:MM string." };
  }
  const timeZone = typeof input.timezone === "string" && input.timezone ? input.timezone : DEFAULT_SCHEDULE_TIMEZONE;
  if (!isValidTimeZone(timeZone)) {
    return { ok: false, error: `Unknown timezone: ${timeZone}` };
  }
  return { ok: true, cadence: { daysOfWeek: normalizedDays, time, timeZone } };
}

type ZonedParts = { year: number; month: number; day: number; weekday: number };

function zonedParts(timeZone: string, instant: Date): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    weekday: "short",
  }).formatToParts(instant);
  const byType = new Map(parts.map((part) => [part.type, part.value]));
  const weekdayByName: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(byType.get("year")),
    month: Number(byType.get("month")),
    day: Number(byType.get("day")),
    weekday: weekdayByName[byType.get("weekday") ?? ""] ?? 0,
  };
}

/** Milliseconds the zone is ahead of UTC at the given instant. */
function zoneOffsetMs(timeZone: string, instant: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const byType = new Map(parts.map((part) => [part.type, part.value]));
  const asUtc = Date.UTC(
    Number(byType.get("year")),
    Number(byType.get("month")) - 1,
    Number(byType.get("day")),
    Number(byType.get("hour")),
    Number(byType.get("minute")),
    Number(byType.get("second")),
  );
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** The UTC instant of a wall-clock time in a zone, refined once for DST edges. */
function zonedTimeToUtc(timeZone: string, year: number, month: number, day: number, hour: number, minute: number): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  let utc = guess - zoneOffsetMs(timeZone, new Date(guess));
  const refined = guess - zoneOffsetMs(timeZone, new Date(utc));
  if (refined !== utc) utc = refined;
  return new Date(utc);
}

/**
 * The next instant the cadence fires, strictly after `from`. Searches at
 * most eight days ahead, which always covers a weekly cadence.
 */
export function nextRunAfter(cadence: ScheduleCadence, from: Date): Date {
  const [hour, minute] = cadence.time.split(":").map(Number);
  const start = zonedParts(cadence.timeZone, from);
  for (let addDays = 0; addDays <= 7; addDays++) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + addDays));
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    if (!cadence.daysOfWeek.includes(date.getUTCDay())) continue;
    const candidate = zonedTimeToUtc(cadence.timeZone, year, month, day, hour, minute);
    if (candidate.getTime() > from.getTime()) return candidate;
  }
  // Unreachable for a validated cadence (daysOfWeek is non-empty), but
  // never loop forever on a hand-edited row.
  return zonedTimeToUtc(cadence.timeZone, start.year, start.month, start.day + 7, hour, minute);
}

export type ScheduleLike = {
  enabled: boolean;
  next_run_at: string | Date | null;
};

/** A schedule is due when it is enabled and its next run has arrived. */
export function isScheduleDue(schedule: ScheduleLike, now: Date): boolean {
  if (!schedule.enabled || !schedule.next_run_at) return false;
  return new Date(schedule.next_run_at).getTime() <= now.getTime();
}

export type ScheduleFireAction = "initialize" | "fire" | "skip_open_task" | "not_due";

/**
 * What a tick should do with one schedule:
 * - `initialize`: next_run_at was never set (a fresh seed) — compute it
 *   without firing, so enabling a schedule never fires immediately at an
 *   arbitrary time of day.
 * - `fire`: due, and no earlier scheduled task is still open.
 * - `skip_open_task`: due, but the previous scheduled task is still
 *   todo/in_progress — advance the cadence instead of piling up work.
 * - `not_due`: nothing to do.
 */
export function planScheduleFire(schedule: ScheduleLike, openTaskExists: boolean, now: Date): ScheduleFireAction {
  if (!schedule.enabled) return "not_due";
  if (!schedule.next_run_at) return "initialize";
  if (!isScheduleDue(schedule, now)) return "not_due";
  return openTaskExists ? "skip_open_task" : "fire";
}

/** The tick secret may ride in the JSON body when a caller cannot set headers. */
export function bodyScheduleSecret(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const value = (body as Record<string, unknown>)[SCHEDULE_SECRET_FIELD];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** …or as a `key` query parameter, for the simplest possible cron call. */
export function queryScheduleSecret(url: string): string | null {
  try {
    const value = new URL(url).searchParams.get(SCHEDULE_SECRET_PARAM);
    return value && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export type TickAuthStatus = "unconfigured" | "unauthorized" | "ok";

/**
 * Compare the caller-provided tick secret with the configured one in
 * constant time. An unset/empty configured secret means the endpoint is
 * not configured at all and must refuse every call.
 */
export function tickAuthStatus(provided: string | null, expected: string | undefined): TickAuthStatus {
  if (!expected) return "unconfigured";
  if (!provided) return "unauthorized";
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  if (providedBuffer.length !== expectedBuffer.length) return "unauthorized";
  return timingSafeEqual(providedBuffer, expectedBuffer) ? "ok" : "unauthorized";
}
