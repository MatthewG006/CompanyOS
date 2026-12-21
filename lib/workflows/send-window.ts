// Send-window hold for approved outbound email.
//
// Approved email does not dispatch immediately at any hour: it waits for
// the next good response window, weekdays 8:00 AM-12:00 PM
// America/New_York. First-touch cold outreach prefers Wednesday/Thursday
// (the cold-email brief Sales adopted), so a first touch approved outside
// a Wed/Thu window holds until the next Wed/Thu 8:00 AM ET. Follow-ups
// and replies use the next weekday window. Approval inside the applicable
// window sends immediately (the returned time is `now`).
//
// The hold is stored in outbound_messages.next_attempt_at, which the tick
// dispatcher already honors (it only claims rows with
// next_attempt_at <= NOW()), so no schema change is needed.

export const SEND_WINDOW_TIME_ZONE = "America/New_York";
export const SEND_WINDOW_START_HOUR = 8;
export const SEND_WINDOW_END_HOUR = 12;

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

type EtParts = {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
  minute: number;
  second: number;
  weekday: number; // 0=Sun .. 6=Sat
};

const formatter = new Intl.DateTimeFormat("en-US", {
  timeZone: SEND_WINDOW_TIME_ZONE,
  weekday: "short",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function etParts(date: Date): EtParts {
  const parts = Object.fromEntries(
    formatter.formatToParts(date).map((part) => [part.type, part.value]),
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAYS.indexOf(parts.weekday as (typeof WEEKDAYS)[number]),
  };
}

// Convert an America/New_York wall-clock time to the UTC instant. The UTC
// offset is derived from Intl at a first guess and refined once, which
// handles EST/EDT and DST transition days (8 AM never falls in the
// spring-forward gap or fall-back repeated hour).
function etWallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
): Date {
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, 0, 0);
  let utc = wallAsUtc;
  for (let i = 0; i < 2; i += 1) {
    const seen = etParts(new Date(utc));
    const seenAsUtc = Date.UTC(
      seen.year,
      seen.month - 1,
      seen.day,
      seen.hour,
      seen.minute,
      seen.second,
    );
    utc = wallAsUtc - (seenAsUtc - utc);
  }
  return new Date(utc);
}

function isWindowDay(weekday: number, firstTouch: boolean): boolean {
  // First touches: Wednesday (3) / Thursday (4). Otherwise Mon-Fri.
  return firstTouch ? weekday === 3 || weekday === 4 : weekday >= 1 && weekday <= 5;
}

/**
 * Earliest instant >= `now` at which an approved email may dispatch.
 * Returns `now` itself when approval lands inside the applicable window.
 */
export function nextSendWindowStart(now: Date, firstTouch: boolean): Date {
  const parts = etParts(now);
  for (let addDays = 0; addDays < 8; addDays += 1) {
    const weekday = (parts.weekday + addDays) % 7;
    if (!isWindowDay(weekday, firstTouch)) continue;
    if (addDays === 0) {
      if (
        parts.hour >= SEND_WINDOW_START_HOUR &&
        parts.hour < SEND_WINDOW_END_HOUR
      ) {
        return now;
      }
      if (parts.hour >= SEND_WINDOW_END_HOUR) continue; // today's window closed
      // Before 8 AM on a window day: hold until 8 AM today.
    }
    // Calendar date `addDays` after today in ET (Date.UTC normalizes
    // month/year overflow; only the y/m/d fields are read back).
    const target = new Date(
      Date.UTC(parts.year, parts.month - 1, parts.day + addDays),
    );
    return etWallTimeToUtc(
      target.getUTCFullYear(),
      target.getUTCMonth() + 1,
      target.getUTCDate(),
      SEND_WINDOW_START_HOUR,
    );
  }
  // Unreachable: every 7-day span contains a window day.
  return now;
}
