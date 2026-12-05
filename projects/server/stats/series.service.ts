import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { unreachable } from '../../shared/utils/type-assertion';
import { isPrismaError } from '../common/prisma-errors';
import { NotFoundByIdError, StandardError } from '../common/standard-error';
import { PrismaService } from '../services';
import {
  type BucketUnit,
  bucketKeyFormat,
  bucketRange,
  bucketStartFromKey,
  bucketStartOfInstant
} from './calendar';

export const metricNames = ['views', 'uniqueViews', 'favorites'] as const;

export type Metric = (typeof metricNames)[number];

export interface SeriesQuery {
  readonly metrics: readonly Metric[];
  readonly creatorId: string;
  readonly bucket: BucketUnit;
  readonly timezone: string;
}

export interface SeriesResult {
  readonly asOf: Date;
  readonly timezone: string;
  readonly bucket: BucketUnit;
  readonly buckets: readonly string[];
  /**
   * One entry, holding one count per bucket for each metric asked.
   */
  readonly series: ReadonlyArray<Readonly<Record<string, number[]>>>;
  readonly skipped: readonly string[];
}

type AggregateRawDelegate = Pick<PrismaService['view'] | PrismaService['favorite'], 'aggregateRaw'>;

/**
 * Computes the statistics API's time series from the raw View and Favorite records, per request.
 */
@Injectable()
export class SeriesService {
  /**
   * Database time one request may spend, every aggregation it runs included.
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

    const creator = await this.prisma.creator.findUnique({
      where: { id: query.creatorId },
      select: { screenshots: { select: { id: true } } }
    });

    if (!creator) {
      throw new NotFoundByIdError(query.creatorId);
    }

    const match = {
      $match: { screenshotId: { $in: creator.screenshots.map(({ id }) => ({ $oid: id })) } }
    };

    const counts: Array<Map<string, number>> = [];

    // A creator without screenshots still runs the pipelines, so MongoDB checks the timezone.
    for (const metric of query.metrics) {
      // oxlint-disable-next-line no-await-in-loop - each runs under what the previous ones left
      counts.push(await this.countPerBucket(metric, match, { ...query, deadline }));
    }

    const asOf = new Date();

    const [firstBucket] = counts.flatMap(perBucket => [...perBucket.keys()]).toSorted();

    const currentBucket = bucketStartOfInstant(asOf, query.bucket, query.timezone);

    const buckets = firstBucket ? bucketRange(firstBucket, currentBucket, query.bucket) : [];

    const entry = Object.fromEntries(
      query.metrics.map((metric, index) => [
        metric,
        buckets.map(bucket => counts[index]?.get(bucket) ?? 0)
      ])
    );

    return {
      asOf,
      timezone: query.timezone,
      bucket: query.bucket,
      buckets,
      series: [entry],
      skipped: []
    };
  }

  /**
   * Counts one metric's events per bucket, keyed by the bucket's name.
   */
  private async countPerBucket(
    metric: Metric,
    match: object,
    options: Readonly<{ bucket: BucketUnit; timezone: string; deadline: number }>
  ): Promise<Map<string, number>> {
    const [delegate, pipeline] = this.pipelineOf(metric, match, options);

    const rows = await this.aggregate(delegate, pipeline, options.deadline);

    return new Map(rows.map(row => [bucketStartFromKey(row._id, options.bucket), row.count]));
  }

  /**
   * The collection one metric counts, and the pipeline that counts it.
   * Buckets are cut with `$dateToString`, cheaper than `$dateTrunc` with a named timezone.
   */
  private pipelineOf(
    metric: Metric,
    match: object,
    options: Readonly<{ bucket: BucketUnit; timezone: string }>
  ): [delegate: AggregateRawDelegate, pipeline: readonly object[]] {
    const countPerKey = (dateField: string): object => ({
      $group: {
        _id: {
          $dateToString: {
            date: dateField,
            format: bucketKeyFormat(options.bucket),
            timezone: options.timezone
          }
        },
        count: { $sum: 1 }
      }
    });

    switch (metric) {
      case 'views': {
        return [this.prisma.view, [match, countPerKey('$viewedAt')]];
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
            countPerKey('$firstViewedAt')
          ]
        ];
      }
      case 'favorites': {
        return [this.prisma.favorite, [match, countPerKey('$favoritedAt')]];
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
  ): Promise<ReadonlyArray<Readonly<{ _id: string; count: number }>>> {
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
      })) as unknown as ReadonlyArray<Readonly<{ _id: string; count: number }>>;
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
