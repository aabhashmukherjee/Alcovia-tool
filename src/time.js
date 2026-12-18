'use strict';

const IST_OFFSET_MIN = 330; // +05:30 (Asia/Kolkata)
const IST_OFFSET_MS = IST_OFFSET_MIN * 60 * 1000;
const MS_PER_HOUR = 3600 * 1000;

function isValidCalendarDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Parses a strict YYYY-MM-DD date string and returns canonical YYYY-MM-DD or null.
 */
function parseISODateOnly(str) {
  if (typeof str !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!isValidCalendarDate(year, month, day)) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/**
 * Normalizes messy date strings from data files (YYYY-MM-DD or DD/MM/YYYY) to YYYY-MM-DD.
 */
function normalizeDatasetDate(str) {
  const iso = parseISODateOnly(str);
  if (iso) return iso;
  if (typeof str !== 'string') {
    throw new Error(`Invalid date value: ${str}`);
  }
  const dmy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(str.trim());
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    const year = Number(dmy[3]);
    if (isValidCalendarDate(year, month, day)) {
      return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
    }
  }
  throw new Error(`Unrecognized date format: ${str}`);
}

/**
 * Parses an ISO-8601 datetime string with explicit timezone offset (Z or +/-HH:MM).
 * Returns { ok: true, epochMs } or { ok: false, reason: 'date_only' | 'missing_timezone' | 'invalid' }.
 */
function parseISODateTimeStrict(str) {
  if (typeof str !== 'string') {
    return { ok: false, reason: 'invalid' };
  }
  const s = str.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return { ok: false, reason: 'date_only' };
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) {
    return { ok: false, reason: 'missing_timezone' };
  }
  const m =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):(\d{2}))$/.exec(
      s
    );
  if (!m) {
    return { ok: false, reason: 'invalid' };
  }

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] !== undefined ? Number(m[6]) : 0;
  const ms = m[7] !== undefined ? Number(m[7].padEnd(3, '0')) : 0;

  if (!isValidCalendarDate(year, month, day)) {
    return { ok: false, reason: 'invalid' };
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return { ok: false, reason: 'invalid' };
  }

  let offsetMinutes = 0;
  if (m[8] !== 'Z') {
    const sign = m[9] === '+' ? 1 : -1;
    const offH = Number(m[10]);
    const offM = Number(m[11]);
    if (offH > 23 || offM > 59) {
      return { ok: false, reason: 'invalid' };
    }
    offsetMinutes = sign * (offH * 60 + offM);
  }

  const utcMs =
    Date.UTC(year, month - 1, day, hour, minute, second, ms) -
    offsetMinutes * 60 * 1000;

  return { ok: true, epochMs: utcMs };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * Formats an epoch millisecond timestamp in IST (+05:30).
 */
function formatIST(epochMs) {
  const ist = new Date(epochMs + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const m = pad2(ist.getUTCMonth() + 1);
  const d = pad2(ist.getUTCDate());
  const hh = pad2(ist.getUTCHours());
  const mm = pad2(ist.getUTCMinutes());
  const ss = pad2(ist.getUTCSeconds());
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}+05:30`;
}

/**
 * Extracts IST calendar/time parts for a given epoch ms.
 */
function toISTParts(epochMs) {
  const ist = new Date(epochMs + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth() + 1;
  const day = ist.getUTCDate();
  const dayOfWeek = ist.getUTCDay(); // 0=Sun .. 6=Sat
  const minutesFromMidnight = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return {
    year,
    month,
    day,
    dayOfWeek,
    minutesFromMidnight,
    dateStr: `${year}-${pad2(month)}-${pad2(day)}`,
    monthStr: `${year}-${pad2(month)}`,
  };
}

/**
 * FAQ F016: "There are no sessions from 30 December to 3 January."
 */
function isWinterBreakIST(startMs, durationMin) {
  const checkPoint = (ms) => {
    const { month, day } = toISTParts(ms);
    return (month === 12 && day >= 30) || (month === 1 && day <= 3);
  };
  return checkPoint(startMs) || checkPoint(startMs + durationMin * 60 * 1000 - 1);
}

/**
 * FAQ F009: "Workshops run on the second and fourth Saturday of each month, 11 AM to 1 PM IST."
 */
function isWorkshopConflictIST(startMs, durationMin) {
  const startParts = toISTParts(startMs);
  const endParts = toISTParts(startMs + durationMin * 60 * 1000);
  const isSecondOrFourthSaturday = (parts) =>
    parts.dayOfWeek === 6 &&
    (Math.ceil(parts.day / 7) === 2 || Math.ceil(parts.day / 7) === 4);

  const WORKSHOP_START = 11 * 60; // 11:00 IST
  const WORKSHOP_END = 13 * 60;   // 13:00 IST

  if (isSecondOrFourthSaturday(startParts)) {
    const sMin = startParts.minutesFromMidnight;
    const eMin =
      endParts.dateStr === startParts.dateStr
        ? endParts.minutesFromMidnight
        : 24 * 60;
    if (sMin < WORKSHOP_END && WORKSHOP_START < eMin) {
      return true;
    }
  }
  return false;
}

module.exports = {
  MS_PER_HOUR,
  parseISODateOnly,
  normalizeDatasetDate,
  parseISODateTimeStrict,
  formatIST,
  toISTParts,
  isWinterBreakIST,
  isWorkshopConflictIST,
};
