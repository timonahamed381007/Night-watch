'use strict';

/**
 * Dhaka Time (+06:00) & Hourly Hold Bucket Helpers
 * Timestamps in Night Watch are always whole-second ISO strings in Bangladesh Standard Time:
 * YYYY-MM-DDTHH:MM:SS+06:00
 */

const DHAKA_TS_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidCalendarDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

function isValidDateString(value) {
  if (typeof value !== 'string') return false;
  const match = DATE_ONLY_REGEX.exec(value);
  if (!match) return false;
  return isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

function isValidDhakaTimestamp(ts) {
  if (typeof ts !== 'string') return false;
  const match = DHAKA_TS_REGEX.exec(ts);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (!isValidCalendarDate(year, month, day)) return false;
  if (hour < 0 || hour > 23) return false;
  if (minute < 0 || minute > 59) return false;
  if (second < 0 || second > 59) return false;

  return true;
}

function parseDhakaTimestampMs(ts) {
  if (!isValidDhakaTimestamp(ts)) {
    throw new Error(`Invalid Dhaka timestamp: ${ts}`);
  }
  return Date.parse(ts);
}

/**
 * Extracts the Dhaka local hour bucket key (YYYY-MM-DDTHH+06:00) for Section 10.3
 * hourly analyst hold capacity tracking.
 */
function getDhakaHourBucket(ts) {
  if (!isValidDhakaTimestamp(ts)) {
    throw new Error(`Invalid Dhaka timestamp for hour bucket: ${ts}`);
  }
  return `${ts.slice(0, 13)}+06:00`;
}

function getDhakaHour(ts) {
  if (!isValidDhakaTimestamp(ts)) {
    throw new Error(`Invalid Dhaka timestamp: ${ts}`);
  }
  return Number(ts.slice(11, 13));
}

function getDhakaDate(ts) {
  if (!isValidDhakaTimestamp(ts)) {
    throw new Error(`Invalid Dhaka timestamp: ${ts}`);
  }
  return ts.slice(0, 10);
}

/**
 * Computes calendar days difference in Dhaka between event.ts (YYYY-MM-DD...)
 * and a YYYY-MM-DD date string (e.g. counterparty.first_seen).
 */
function diffCalendarDaysDhaka(eventTs, earlierDateStr) {
  const eventDate = getDhakaDate(eventTs);
  const [y1, m1, d1] = eventDate.split('-').map(Number);
  const [y2, m2, d2] = earlierDateStr.split('-').map(Number);
  const utc1 = Date.UTC(y1, m1 - 1, d1);
  const utc2 = Date.UTC(y2, m2 - 1, d2);
  return Math.floor((utc1 - utc2) / 86400000);
}

function diffSeconds(laterTs, earlierTs) {
  return Math.floor((parseDhakaTimestampMs(laterTs) - parseDhakaTimestampMs(earlierTs)) / 1000);
}

/**
 * Whole minutes rounded down (Rule Language §1.6 item 4).
 */
function diffWholeMinutes(laterTs, earlierTs) {
  return Math.floor((parseDhakaTimestampMs(laterTs) - parseDhakaTimestampMs(earlierTs)) / 60000);
}

module.exports = {
  DHAKA_TS_REGEX,
  DATE_ONLY_REGEX,
  isValidCalendarDate,
  isValidDateString,
  isValidDhakaTimestamp,
  parseDhakaTimestampMs,
  getDhakaHourBucket,
  getDhakaHour,
  getDhakaDate,
  diffCalendarDaysDhaka,
  diffSeconds,
  diffWholeMinutes,
};
