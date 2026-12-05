/**
 * Calendar arithmetic of the statistics API's buckets.
 * A bucket is named by the local calendar date of its first day, written `YYYY-MM-DD`; the dates
 * are civil dates, held here in UTC `Date`s so that no timezone shifts them.
 */

import assert from 'node:assert/strict';
import { nn, unreachable } from '../../shared/utils/type-assertion';

export const bucketUnits = ['day', 'week', 'month', 'year'] as const;

export type BucketUnit = (typeof bucketUnits)[number];

const HOURS_PER_DAY = 24;

const DAY_IN_MS = HOURS_PER_DAY * 60 * 60 * 1000;

const DAYS_PER_WEEK = 7;

/**
 * The day of January always in the first ISO week of its year.
 */
const ISO_FIRST_WEEK_JANUARY_DAY = 4;

/**
 * The `$dateToString` format whose output {@link bucketStartFromKey} turns into the bucket's name.
 * A week is an ISO week, Monday to Sunday, under its ISO week-numbering year.
 */
export function bucketKeyFormat(unit: BucketUnit): string {
  switch (unit) {
    case 'day': {
      return '%Y-%m-%d';
    }
    case 'week': {
      return '%G-%V';
    }
    case 'month': {
      return '%Y-%m';
    }
    case 'year': {
      return '%Y';
    }
    default: {
      return unreachable(unit);
    }
  }
}

/**
 * The name of the bucket a `$dateToString` key of {@link bucketKeyFormat} stands for.
 */
export function bucketStartFromKey(key: string, unit: BucketUnit): string {
  switch (unit) {
    case 'day': {
      return key;
    }
    case 'week': {
      const [isoYear, isoWeek] = key.split('-').map(Number);

      assert(isoYear != null && isoWeek != null);

      const firstMonday = mondayOf(new Date(Date.UTC(isoYear, 0, ISO_FIRST_WEEK_JANUARY_DAY)));

      return formatDate(
        new Date(firstMonday.getTime() + (isoWeek - 1) * DAYS_PER_WEEK * DAY_IN_MS)
      );
    }
    case 'month': {
      return `${key}-01`;
    }
    case 'year': {
      return `${key}-01-01`;
    }
    default: {
      return unreachable(unit);
    }
  }
}

/**
 * The name of the bucket holding an instant, in the given timezone's calendar.
 */
export function bucketStartOfInstant(instant: Date, unit: BucketUnit, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(instant);

  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    nn(parts.find(candidate => candidate.type == type)).value;

  return bucketStartOfDate(`${part('year')}-${part('month')}-${part('day')}`, unit);
}

/**
 * The name of the bucket holding a calendar date.
 */
export function bucketStartOfDate(date: string, unit: BucketUnit): string {
  const parsed = parseDate(date);

  switch (unit) {
    case 'day': {
      return date;
    }
    case 'week': {
      return formatDate(mondayOf(parsed));
    }
    case 'month': {
      return formatDate(new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), 1)));
    }
    case 'year': {
      return formatDate(new Date(Date.UTC(parsed.getUTCFullYear(), 0, 1)));
    }
    default: {
      return unreachable(unit);
    }
  }
}

/**
 * The calendar date before another.
 */
export function previousDay(date: string): string {
  return formatDate(new Date(parseDate(date).getTime() - DAY_IN_MS));
}

/**
 * Every bucket from `first` to `last`, both included, as named by {@link bucketStartFromKey}.
 */
export function bucketRange(first: string, last: string, unit: BucketUnit): string[] {
  const buckets: string[] = [];

  for (let date = parseDate(first); formatDate(date) <= last; date = nextBucket(date, unit)) {
    buckets.push(formatDate(date));
  }

  return buckets;
}

function nextBucket(date: Date, unit: BucketUnit): Date {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();

  switch (unit) {
    case 'day': {
      return new Date(Date.UTC(year, month, day + 1));
    }
    case 'week': {
      return new Date(Date.UTC(year, month, day + DAYS_PER_WEEK));
    }
    case 'month': {
      return new Date(Date.UTC(year, month + 1, 1));
    }
    case 'year': {
      return new Date(Date.UTC(year + 1, 0, 1));
    }
    default: {
      return unreachable(unit);
    }
  }
}

function mondayOf(date: Date): Date {
  // Sunday is 0, Monday 1.
  const daysSinceMonday = (date.getUTCDay() + DAYS_PER_WEEK - 1) % DAYS_PER_WEEK;

  return new Date(date.getTime() - daysSinceMonday * DAY_IN_MS);
}

function parseDate(date: string): Date {
  return new Date(`${date}T00:00:00Z`);
}

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 'YYYY-MM-DD'.length);
}
