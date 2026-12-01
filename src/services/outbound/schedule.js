'use strict';

/**
 * Time helpers for outbound sends: time zones, quiet hours and recurrence.
 *
 * quiet_hours: { enabled, start: "09:00", end: "21:00", timezone, days: [1..7] }
 *   = the window in which sending is ALLOWED (local time). end < start spans midnight.
 * recurrence:  { frequency: "daily" | "weekly" | "monthly", time: "10:00",
 *                weekdays: [1..7] (weekly), day_of_month: 1..28 (monthly) }
 */

function localParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map(p => [p.type, p.value]));
  const weekday = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[parts.weekday];
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday,
  };
}

/** UTC Date of a wall-clock time in a zone (handles DST by correcting the offset twice). */
function zonedTime(year, month, day, hour, minute, timeZone) {
  let guess = Date.UTC(year, month - 1, day, hour, minute);
  for (let i = 0; i < 2; i++) {
    const p = localParts(new Date(guess), timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    guess += Date.UTC(year, month - 1, day, hour, minute) - asUtc;
  }
  return new Date(guess);
}

function parseHm(value, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || fallback));
  if (!m) throw Object.assign(new Error(`Invalid time "${value}" (use HH:MM)`), { status: 400 });
  return { h: Number(m[1]), m: Number(m[2]) };
}

function validTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Whether `date` is inside the allowed window. */
function inWindow(quiet, date = new Date()) {
  if (!quiet?.enabled) return true;
  const tz = quiet.timezone || 'UTC';
  const p = localParts(date, tz);
  if (quiet.days?.length && !quiet.days.includes(p.weekday)) return false;
  const start = parseHm(quiet.start, '09:00');
  const end = parseHm(quiet.end, '21:00');
  const now = p.hour * 60 + p.minute;
  const s = start.h * 60 + start.m;
  const e = end.h * 60 + end.m;
  return s <= e ? now >= s && now < e : now >= s || now < e;
}

/** Next instant (≥ date) inside the allowed window; `date` itself if it already is. */
function nextAllowed(quiet, date = new Date()) {
  if (inWindow(quiet, date)) return date;
  const tz = quiet.timezone || 'UTC';
  const start = parseHm(quiet.start, '09:00');
  for (let offset = 0; offset <= 8; offset++) {
    const p = localParts(new Date(date.getTime() + offset * 24 * 3600 * 1000), tz);
    const candidate = zonedTime(p.year, p.month, p.day, start.h, start.m, tz);
    if (candidate >= date && inWindow(quiet, new Date(candidate.getTime() + 1000))) return candidate;
  }
  return new Date(date.getTime() + 3600 * 1000);
}

/** Next run of a recurrence strictly after `after`. */
function nextOccurrence(recurrence, timeZone = 'UTC', after = new Date()) {
  if (!recurrence?.frequency) return null;
  const { h, m } = parseHm(recurrence.time, '10:00');
  for (let offset = 0; offset <= 62; offset++) {
    const p = localParts(new Date(after.getTime() + offset * 24 * 3600 * 1000), timeZone);
    const candidate = zonedTime(p.year, p.month, p.day, h, m, timeZone);
    if (candidate <= after) continue;
    const local = localParts(candidate, timeZone);
    if (recurrence.frequency === 'weekly' && recurrence.weekdays?.length && !recurrence.weekdays.includes(local.weekday)) continue;
    if (recurrence.frequency === 'monthly' && local.day !== (recurrence.day_of_month || 1)) continue;
    return candidate;
  }
  return null;
}

module.exports = { localParts, zonedTime, inWindow, nextAllowed, nextOccurrence, validTimeZone, parseHm };
