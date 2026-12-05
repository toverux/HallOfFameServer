import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { JsonObject } from '../../shared/utils/json';
import { unreachable } from '../../shared/utils/type-assertion';
import { isPrismaError } from '../common/prisma-errors';
import { NotFoundByIdError, StandardError } from '../common/standard-error';
import { PrismaService } from '../services';
import {
  type BucketUnit,
  bucketKeyFormat,
  bucketRange,
  bucketStartFromKey,
  bucketStartOfDate,
  bucketStartOfInstant,
  previousDay
} from './calendar';

export const metricNames = ['views', 'uniqueViews', 'favorites'] as const;

export type Metric = (typeof metricNames)[number];

export const splitNames = ['screenshot', 'city'] as const;

export type Split = (typeof splitNames)[number];

export type SeriesScope = Readonly<
  { kind: 'creator'; creatorId: string } | { kind: 'screenshots'; screenshotIds: readonly string[] }
>;

export interface SeriesQuery {
  readonly metrics: readonly Metric[];
  readonly scope: SeriesScope;
  readonly split: Split | undefined;
  readonly bucket: BucketUnit;
  readonly timezone: string;
  /**
   * First calendar date of the range, included.
   */
  readonly from: string | undefined;
  /**
   * Last calendar date of the range, excluded.
   */
  readonly to: string | undefined;
}

export interface SeriesResult {
  readonly asOf: Date;
  readonly timezone: string;
  readonly bucket: BucketUnit;
  readonly buckets: readonly string[];
  /**
   * One entry per series, its label then one count per bucket for each metric asked.
   */
  readonly series: readonly JsonObject[];
  readonly skipped: readonly string[];
}

type AggregateRawDelegate = Pick<PrismaService['view'] | PrismaService['favorite'], 'aggregateRaw'>;

/**
 * A row of a metric's pipeline, the screenshot's ID in MongoDB's extended JSON.
 */
type AggregateRow = Readonly<{
  _id: Readonly<{ bucket: string; screenshotId?: Readonly<{ $oid: string }> }>;
  count: number;
}>;

type ScopeScreenshot = Readonly<{ id: string; creatorId: string; cityName: string }>;

/**
 * A metric's counts, per group then per bucket name; a group is a screenshot's ID, or
 * {@link WHOLE_SCOPE} when the query is not split.
 */
type GroupCounts = ReadonlyMap<string, ReadonlyMap<string, number>>;

/**
 * The group of an unsplit query's counts.
 */
const WHOLE_SCOPE = '';

/**
 * Computes the statistics API's time series from the raw View and Favorite records, per request.
 */
@Injectable()
export class SeriesService {
  /**
   * Time one request may spend in the database, from its first query to its last aggregation's end.
   */
  private static readonly timeBudgetMs = 5000;

  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  /**
   * @throws {NotFoundByIdError} For an unknown creator.
   * @throws {TimezoneRejectedError} When MongoDB refuses the query's timezone.
   * @throws {TimeBudgetExceededError} When the request runs out of database time.
   */
  public async getSeries(query: SeriesQuery): Promise<SeriesResult> {
    const deadline = Date.now() + SeriesService.timeBudgetMs;

    const { screenshots, skipped } = await this.resolveScope(query.scope);

    const match = {
      $match: { screenshotId: { $in: screenshots.map(({ id }) => ({ $oid: id })) } }
    };

    // Side by side, each under what the scope's resolution left, so the budget bounds the request's
    // wall time; an empty scope still runs the pipelines, so MongoDB checks the timezone.
    const counts = await Promise.all(
      query.metrics.map(metric => this.countPerBucket(metric, match, { ...query, deadline }))
    );

    const asOf = new Date();

    const buckets = SeriesService.bucketsOf(counts, query, asOf);

    // oxlint-disable-next-line oxc/no-map-spread - a label of one key, spread once per series
    const series = SeriesService.groupsOf(screenshots, query.split).map(({ label, keys }) => ({
      ...label,
      ...Object.fromEntries(
        query.metrics.map((metric, index) => [
          metric,
          buckets.map(bucket =>
            keys.reduce((sum, key) => sum + (counts[index]?.get(key)?.get(bucket) ?? 0), 0)
          )
        ])
      )
    }));

    return {
      asOf,
      timezone: query.timezone,
      bucket: query.bucket,
      buckets,
      series,
      skipped
    };
  }

  /**
   * The buckets of the response: the query's range, snapped outward to whole buckets, clamped to
   * the scope's first event and to the current bucket.
   */
  private static bucketsOf(
    counts: readonly GroupCounts[],
    query: Readonly<Pick<SeriesQuery, 'bucket' | 'timezone' | 'from' | 'to'>>,
    asOf: Date
  ): string[] {
    let firstEvent: string | undefined;

    for (const perBucket of counts.flatMap(perGroup => [...perGroup.values()])) {
      for (const bucket of perBucket.keys()) {
        firstEvent = firstEvent && firstEvent < bucket ? firstEvent : bucket;
      }
    }

    // A half-open range from a date to itself holds no day.
    if (!firstEvent || (query.from != null && query.from == query.to)) {
      return [];
    }

    const fromBucket =
      query.from == null ? firstEvent : bucketStartOfDate(query.from, query.bucket);

    const currentBucket = bucketStartOfInstant(asOf, query.bucket, query.timezone);

    const toBucket =
      query.to == null ? currentBucket : bucketStartOfDate(previousDay(query.to), query.bucket);

    // Empty when the range lies wholly outside the scope's history.
    return bucketRange(
      fromBucket > firstEvent ? fromBucket : firstEvent,
      toBucket < currentBucket ? toBucket : currentBucket,
      query.bucket
    );
  }

  /**
   * The series of the response, each with its label and the groups of counts it sums, in the
   * response's order.
   */
  private static groupsOf(
    screenshots: readonly ScopeScreenshot[],
    split: Split | undefined
  ): Array<Readonly<{ label: JsonObject; keys: readonly string[] }>> {
    switch (split) {
      case undefined: {
        return [{ label: {}, keys: [WHOLE_SCOPE] }];
      }
      case 'screenshot': {
        return screenshots.map(({ id }) => ({ label: { screenshot: id }, keys: [id] }));
      }
      case 'city': {
        // One creator's screenshots of the same name, in the order of their first upload.
        const cities = new Map<string, { name: string; creator: string; screenshots: string[] }>();

        for (const { id, creatorId, cityName } of screenshots) {
          const key = JSON.stringify([creatorId, cityName]);

          const city = cities.get(key) ?? { name: cityName, creator: creatorId, screenshots: [] };

          city.screenshots.push(id);
          cities.set(key, city);
        }

        return [...cities.values()].map(city => ({ label: { city }, keys: city.screenshots }));
      }
      default: {
        return unreachable(split);
      }
    }
  }

  /**
   * The scope's screenshots, oldest upload first, and the IDs of a list naming none.
   *
   * @throws {NotFoundByIdError} For an unknown creator.
   */
  private async resolveScope(
    scope: SeriesScope
  ): Promise<Readonly<{ screenshots: readonly ScopeScreenshot[]; skipped: readonly string[] }>> {
    const select = { id: true, creatorId: true, cityName: true } as const;

    const orderBy = [{ createdAt: 'asc' }, { id: 'asc' }] as const;

    switch (scope.kind) {
      case 'creator': {
        const creator = await this.prisma.creator.findUnique({
          where: { id: scope.creatorId },
          select: { screenshots: { select, orderBy: [...orderBy] } }
        });

        if (!creator) {
          throw new NotFoundByIdError(scope.creatorId);
        }

        return { screenshots: creator.screenshots, skipped: [] };
      }
      case 'screenshots': {
        const screenshots = await this.prisma.screenshot.findMany({
          where: { id: { in: [...scope.screenshotIds] } },
          select,
          orderBy: [...orderBy]
        });

        const found = new Set(screenshots.map(({ id }) => id));

        return { screenshots, skipped: scope.screenshotIds.filter(id => !found.has(id)) };
      }
      default: {
        return unreachable(scope);
      }
    }
  }

  /**
   * Counts one metric's events per bucket, over the whole history, per screenshot when the query is
   * split.
   */
  private async countPerBucket(
    metric: Metric,
    match: object,
    options: Readonly<{
      split: Split | undefined;
      bucket: BucketUnit;
      timezone: string;
      deadline: number;
    }>
  ): Promise<GroupCounts> {
    const [delegate, pipeline] = this.pipelineOf(metric, match, options);

    const rows = await this.aggregate(delegate, pipeline, options.deadline);

    const counts = new Map<string, Map<string, number>>();

    for (const { _id, count } of rows) {
      const group = _id.screenshotId?.$oid ?? WHOLE_SCOPE;

      const perBucket = counts.get(group) ?? new Map<string, number>();

      perBucket.set(bucketStartFromKey(_id.bucket, options.bucket), count);
      counts.set(group, perBucket);
    }

    return counts;
  }

  /**
   * The collection one metric counts, and the pipeline that counts it.
   * Buckets are cut with `$dateToString`, cheaper than `$dateTrunc` with a named timezone.
   */
  private pipelineOf(
    metric: Metric,
    match: object,
    options: Readonly<{ split: Split | undefined; bucket: BucketUnit; timezone: string }>
  ): [delegate: AggregateRawDelegate, pipeline: readonly object[]] {
    const countPerKey = (dateField: string, screenshotField: string): object => ({
      $group: {
        _id: {
          bucket: {
            $dateToString: {
              date: dateField,
              format: bucketKeyFormat(options.bucket),
              timezone: options.timezone
            }
          },
          // A split's series are summed from per-screenshot counts.
          ...(options.split && { screenshotId: screenshotField })
        },
        count: { $sum: 1 }
      }
    });

    switch (metric) {
      case 'views': {
        return [this.prisma.view, [match, countPerKey('$viewedAt', '$screenshotId')]];
      }
      case 'uniqueViews': {
        return [
          this.prisma.view,
          [
            match,
            // A unique view is the first view of a (viewer, screenshot) pair.
            {
              $group: {
                _id: { screenshotId: '$screenshotId', creatorId: '$creatorId' },
                firstViewedAt: { $min: '$viewedAt' }
              }
            },
            countPerKey('$firstViewedAt', '$_id.screenshotId')
          ]
        ];
      }
      case 'favorites': {
        return [this.prisma.favorite, [match, countPerKey('$favoritedAt', '$screenshotId')]];
      }
      default: {
        return unreachable(metric);
      }
    }
  }

  /**
   * Runs a pipeline under what is left of the request's time budget.
   */
  private async aggregate(
    delegate: AggregateRawDelegate,
    pipeline: readonly object[],
    deadline: number
  ): Promise<readonly AggregateRow[]> {
    const remainingMs = deadline - Date.now();

    // A `maxTimeMS` of 0 would mean no limit at all.
    if (remainingMs <= 0) {
      throw new TimeBudgetExceededError();
    }

    try {
      // `aggregateRaw` returns untyped JSON; the pipeline's last `$group` fixes the row shape.
      return (await delegate.aggregateRaw({
        pipeline: [...pipeline],
        options: { maxTimeMS: remainingMs }
      })) as unknown as readonly AggregateRow[];
    } catch (error) {
      // The raw command's error carries MongoDB's error code in its message only.
      if (isPrismaError(error) && error.code == 'P2010') {
        if (error.message.includes('MaxTimeMSExpired')) {
          throw new TimeBudgetExceededError({ cause: error });
        }

        if (error.message.includes('unrecognized time zone identifier')) {
          throw new TimezoneRejectedError({ cause: error });
        }
      }

      throw error;
    }
  }
}

export class TimeBudgetExceededError extends StandardError {
  public override httpErrorType = ServiceUnavailableException;

  public override readonly isReported = false;

  public constructor(options?: ErrorOptions) {
    super(
      `This query took longer than the server allows. Ask for fewer metrics or fewer screenshots.`,
      options
    );
  }
}

/**
 * A timezone the query's validation accepted and MongoDB refused, such as a name in the wrong
 * letter case.
 */
export class TimezoneRejectedError extends Error {
  public constructor(options?: ErrorOptions) {
    super(`MongoDB does not know the query's timezone.`, options);
  }
}
