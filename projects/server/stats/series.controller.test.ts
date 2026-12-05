import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { Logger } from '@nestjs/common';
import { type Creator, Prisma, type Screenshot } from '#prisma-lib/client';
import { config } from '../config';
import { createCreator, createFavorite, createScreenshot, createView } from '../testing/factories';
import { createTestApp, type TestApp } from '../testing/test-app';

const now = new Date('2026-12-05T10:31:07Z');

interface SeriesBody {
  readonly buckets: readonly string[];
  readonly series: ReadonlyArray<Readonly<Record<string, readonly number[]>>>;
}

describe('SeriesController', () => {
  let testApp: TestApp;

  beforeEach(async () => {
    setSystemTime(now);

    testApp = await createTestApp();
  });

  afterEach(async () => {
    setSystemTime();

    await testApp.app.close();
  });

  describe('GET /api/stats/v1/series', () => {
    let creator: Creator;
    let viewer: Creator;
    let screenshot: Screenshot;

    beforeEach(async () => {
      creator = await createCreator(testApp.prisma);
      viewer = await createCreator(testApp.prisma);
      screenshot = await createScreenshot(testApp.prisma, creator);
    });

    function viewAt(at: string, by = viewer, of = screenshot): Promise<unknown> {
      return createView(testApp.prisma, of, by, { viewedAt: new Date(at) });
    }

    function get(query: string): ReturnType<TestApp['app']['inject']> {
      return testApp.app.inject({ method: 'GET', url: `/api/stats/v1/series?${query}` });
    }

    /**
     * The counts of one metric, keyed by bucket and without the empty buckets.
     */
    async function countsOf(query: string, metric: string): Promise<Record<string, number>> {
      const response = await get(query);

      expect(response.statusCode).toBe(200);

      const { buckets, series } = response.json<SeriesBody>();

      return Object.fromEntries(
        buckets
          .map((bucket, index) => [bucket, series[0]?.[metric]?.[index] ?? 0] as const)
          .filter(([, count]) => count > 0)
      );
    }

    test(`counts a creator's views per day, from their first event to today`, async () => {
      await viewAt('2026-12-02T08:00:00Z');
      await viewAt('2026-12-04T23:59:59Z');

      const response = await get(`creator=${creator.id}&bucket=day&metrics=views&timezone=UTC`);

      expect(response.statusCode).toBe(200);

      expect(response.json<unknown>()).toEqual({
        asOf: now.toISOString(),
        timezone: 'UTC',
        bucket: 'day',
        buckets: ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'],
        series: [{ views: [1, 0, 1, 0] }],
        skipped: []
      });
    });

    test(`answers all three metrics over the creator's screenshots, in UTC`, async () => {
      const otherScreenshot = await createScreenshot(testApp.prisma, creator);
      const otherCreatorsScreenshot = await createScreenshot(testApp.prisma, viewer);

      await viewAt('2026-12-03T10:00:00Z');
      await viewAt('2026-12-03T11:00:00Z');
      await viewAt('2026-12-04T10:00:00Z', viewer, otherScreenshot);
      await viewAt('2026-12-04T10:00:00Z', creator, otherCreatorsScreenshot);

      await createFavorite(testApp.prisma, screenshot, viewer, {
        favoritedAt: new Date('2026-12-05T00:00:00Z')
      });

      const response = await get(`creator=${creator.id}&bucket=day`);

      expect(response.statusCode).toBe(200);

      expect(response.json<unknown>()).toEqual({
        asOf: now.toISOString(),
        timezone: 'UTC',
        bucket: 'day',
        buckets: ['2026-12-03', '2026-12-04', '2026-12-05'],
        series: [{ views: [2, 1, 0], uniqueViews: [1, 1, 0], favorites: [0, 0, 1] }],
        skipped: []
      });
    });

    test(`answers the metrics asked, a repeated one once, in the response's order`, async () => {
      await viewAt('2026-12-05T08:00:00Z');

      const response = await get(
        `creator=${creator.id}&bucket=day&metrics=favorites,views,favorites&timezone=UTC`
      );

      expect(response.statusCode).toBe(200);
      expect(response.json<SeriesBody>().series).toEqual([{ views: [1], favorites: [0] }]);
    });

    test(`starts the buckets at the first event among the metrics asked`, async () => {
      await viewAt('2026-12-01T08:00:00Z');

      await createFavorite(testApp.prisma, screenshot, viewer, {
        favoritedAt: new Date('2026-12-04T08:00:00Z')
      });

      const response = await get(`creator=${creator.id}&bucket=day&metrics=favorites`);

      expect(response.statusCode).toBe(200);

      expect(response.json<unknown>()).toEqual({
        asOf: now.toISOString(),
        timezone: 'UTC',
        bucket: 'day',
        buckets: ['2026-12-04', '2026-12-05'],
        series: [{ favorites: [1, 0] }],
        skipped: []
      });
    });

    test(`counts a unique view on the first view of each viewer and screenshot pair`, async () => {
      const otherViewer = await createCreator(testApp.prisma);
      const otherScreenshot = await createScreenshot(testApp.prisma, creator);

      await viewAt('2026-12-02T08:00:00Z');
      // Repeat views of the same pair.
      await viewAt('2026-12-02T09:00:00Z');
      await viewAt('2026-12-04T09:00:00Z');
      // The same viewer on another screenshot is another pair.
      await viewAt('2026-12-04T10:00:00Z', viewer, otherScreenshot);
      await viewAt('2026-12-03T10:00:00Z', otherViewer);

      expect(await countsOf(`creator=${creator.id}&bucket=day`, 'uniqueViews')).toEqual({
        '2026-12-02': 1,
        '2026-12-03': 1,
        '2026-12-04': 1
      });
    });

    test(`credits a unique view to its earliest date, inserted after a later one`, async () => {
      // As a screenshot merge leaves it: the earlier view is the later record.
      await viewAt('2026-12-04T08:00:00Z');
      await viewAt('2026-12-02T08:00:00Z');

      expect(await countsOf(`creator=${creator.id}&bucket=day`, 'uniqueViews')).toEqual({
        '2026-12-02': 1
      });
    });

    test.each([
      [
        'days across the fall-back change',
        'bucket=day&timezone=Europe/Paris',
        [
          '2026-10-24T21:59:59Z',
          '2026-10-24T22:00:00Z',
          '2026-10-25T22:59:59Z',
          '2026-10-25T23:00:00Z'
        ],
        { '2026-10-24': 1, '2026-10-25': 2, '2026-10-26': 1 }
      ],
      [
        'days across the spring-forward change',
        'bucket=day&timezone=America/New_York',
        [
          '2026-03-08T04:59:59Z',
          '2026-03-08T05:00:00Z',
          '2026-03-09T03:59:59Z',
          '2026-03-09T04:00:00Z'
        ],
        { '2026-03-07': 1, '2026-03-08': 2, '2026-03-09': 1 }
      ],
      [
        'days with a half-hour offset',
        'bucket=day&timezone=Asia/Kolkata',
        ['2026-12-01T18:29:59Z', '2026-12-01T18:30:00Z'],
        { '2026-12-01': 1, '2026-12-02': 1 }
      ],
      [
        'Monday weeks',
        'bucket=week&timezone=Europe/Paris',
        ['2026-11-29T22:59:59Z', '2026-11-29T23:00:00Z', '2026-12-05T08:00:00Z'],
        { '2026-11-23': 1, '2026-11-30': 2 }
      ],
      [
        'weeks across a year end, named by their Monday',
        'bucket=week&timezone=UTC',
        [
          '2025-12-28T12:00:00Z',
          '2025-12-29T12:00:00Z',
          '2026-01-04T12:00:00Z',
          '2026-01-05T12:00:00Z'
        ],
        { '2025-12-22': 1, '2025-12-29': 2, '2026-01-05': 1 }
      ],
      [
        'months in the local calendar',
        'bucket=month&timezone=Europe/Paris',
        ['2026-10-31T22:59:59Z', '2026-10-31T23:00:00Z'],
        { '2026-10-01': 1, '2026-11-01': 1 }
      ],
      [
        'years in the local calendar',
        'bucket=year&timezone=Asia/Kolkata',
        ['2025-12-31T18:29:59Z', '2025-12-31T18:30:00Z'],
        { '2025-01-01': 1, '2026-01-01': 1 }
      ]
    ] as const)(`cuts %s`, async (_case, query, viewDates, expected) => {
      for (const [index, viewedAt] of viewDates.entries()) {
        // A viewer per view, so each is also a unique view.
        // oxlint-disable-next-line no-await-in-loop - sequential factory numbering
        const eachViewer = index ? await createCreator(testApp.prisma) : viewer;

        // oxlint-disable-next-line no-await-in-loop - sequential factory numbering
        await viewAt(viewedAt, eachViewer);
      }

      expect(await countsOf(`creator=${creator.id}&${query}`, 'views')).toEqual(expected);
      expect(await countsOf(`creator=${creator.id}&${query}`, 'uniqueViews')).toEqual(expected);
    });

    test(`answers continuous buckets up to the current one, named by their first day`, async () => {
      await viewAt('2026-09-30T23:00:00Z');

      const response = await get(`creator=${creator.id}&bucket=month&timezone=Europe/Paris`);

      expect(response.statusCode).toBe(200);

      expect(response.json<unknown>()).toEqual({
        asOf: now.toISOString(),
        timezone: 'Europe/Paris',
        bucket: 'month',
        buckets: ['2026-10-01', '2026-11-01', '2026-12-01'],
        series: [{ views: [1, 0, 0], uniqueViews: [1, 0, 0], favorites: [0, 0, 0] }],
        skipped: []
      });
    });

    test(`cuts the buckets as $dateTrunc does`, async () => {
      const instants = [
        // Around the fall-back and spring-forward changes of Europe and North America.
        '2026-10-24T21:30:00Z',
        '2026-10-25T00:30:00Z',
        '2026-10-25T01:30:00Z',
        '2026-10-25T22:30:00Z',
        '2026-11-01T05:30:00Z',
        '2026-11-01T06:30:00Z',
        '2026-03-08T06:30:00Z',
        '2026-03-29T00:30:00Z',
        '2026-03-29T01:30:00Z',
        // Around year ends, with ISO weeks that straddle them.
        '2020-12-31T18:00:00Z',
        '2021-01-01T00:15:00Z',
        '2021-01-03T23:45:00Z',
        '2021-01-04T00:15:00Z',
        '2025-12-31T18:45:00Z',
        '2026-01-01T04:00:00Z',
        // Around a half-hour midnight.
        '2026-12-01T18:15:00Z',
        '2026-12-01T18:45:00Z'
      ];

      for (const instant of instants) {
        // oxlint-disable-next-line no-await-in-loop - sequential inserts
        await viewAt(instant);
      }

      for (const timezone of ['Europe/Paris', 'America/New_York', 'Asia/Kolkata', 'UTC']) {
        for (const unit of ['day', 'week', 'month', 'year']) {
          // oxlint-disable-next-line no-await-in-loop - one request at a time
          const counts = await countsOf(
            `creator=${creator.id}&metrics=views&bucket=${unit}&timezone=${timezone}`,
            'views'
          );

          // `aggregateRaw` returns untyped JSON; the pipeline's `$group` fixes the row shape.
          // oxlint-disable-next-line no-await-in-loop - one aggregation at a time
          const truncated = (await testApp.prisma.view.aggregateRaw({
            pipeline: [
              {
                $group: {
                  _id: {
                    $dateToString: {
                      date: {
                        $dateTrunc: { date: '$viewedAt', unit, timezone, startOfWeek: 'monday' }
                      },
                      format: '%Y-%m-%d',
                      timezone
                    }
                  },
                  count: { $sum: 1 }
                }
              }
            ]
          })) as unknown as ReadonlyArray<{ _id: string; count: number }>;

          expect({ timezone, unit, counts }).toEqual({
            timezone,
            unit,
            counts: Object.fromEntries(truncated.map(row => [row._id, row.count]))
          });
        }
      }
    });

    test(`accepts a timezone alias, and echoes it`, async () => {
      await viewAt('2026-12-05T08:00:00Z');

      const response = await get(`creator=${creator.id}&bucket=day&timezone=Asia/Calcutta`);

      expect(response.statusCode).toBe(200);
      expect(response.json<{ timezone: string }>().timezone).toBe('Asia/Calcutta');
    });

    test(`answers empty buckets and counts for a creator with no event`, async () => {
      const response = await get(`creator=${creator.id}&bucket=week&timezone=Europe/Paris`);

      expect(response.statusCode).toBe(200);

      expect(response.json<unknown>()).toEqual({
        asOf: now.toISOString(),
        timezone: 'Europe/Paris',
        bucket: 'week',
        buckets: [],
        series: [{ views: [], uniqueViews: [], favorites: [] }],
        skipped: []
      });
    });

    test(`answers empty buckets for a creator with no screenshot`, async () => {
      const response = await get(`creator=${viewer.id}&bucket=day&timezone=UTC`);

      expect(response.statusCode).toBe(200);

      expect(response.json<unknown>()).toEqual({
        asOf: now.toISOString(),
        timezone: 'UTC',
        bucket: 'day',
        buckets: [],
        series: [{ views: [], uniqueViews: [], favorites: [] }],
        skipped: []
      });
    });

    test(`answers 400 for a timezone MongoDB refuses, with no screenshot to count`, async () => {
      const response = await get(`creator=${viewer.id}&bucket=day&timezone=europe/paris`);

      expect(response.statusCode).toBe(400);
    });

    test(`lets a response be cached for five minutes`, async () => {
      const response = await get(`creator=${creator.id}&bucket=day&timezone=UTC`);

      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('public, max-age=300');
    });

    test(`answers 404 for an unknown creator, uncached`, async () => {
      const unknownId = '0123456789abcdef01234567';

      const response = await get(`creator=${unknownId}&bucket=day&timezone=UTC`);

      expect(response.statusCode).toBe(404);
      expect(response.headers['cache-control']).toBeUndefined();

      expect(response.json<unknown>()).toEqual({
        statusCode: 404,
        message: `Could not find resource with ID "${unknownId}".`,
        error: 'NotFoundByIdError'
      });
    });

    test.each([
      [
        'an unknown parameter',
        'creator=$creator&bucket=day&split=city',
        {
          errors: [
            `Unknown parameter(s): split, expected any of: metrics, creator, bucket, timezone.`
          ]
        }
      ],
      [
        'an unknown metric',
        'creator=$creator&bucket=day&metrics=views,likes',
        {
          errors: [],
          properties: {
            metrics: {
              errors: [`Unknown metric "likes", expected any of: views, uniqueViews, favorites.`]
            }
          }
        }
      ],
      [
        'an unknown bucket',
        'creator=$creator&bucket=hour',
        {
          errors: [],
          properties: { bucket: { errors: [`Expected one of: day, week, month, year.`] } }
        }
      ],
      [
        'a missing bucket',
        'creator=$creator',
        {
          errors: [],
          properties: { bucket: { errors: [`Expected one of: day, week, month, year.`] } }
        }
      ],
      [
        'a repeated parameter',
        'creator=$creator&bucket=day&bucket=week',
        {
          errors: [],
          properties: { bucket: { errors: [`Expected one of: day, week, month, year.`] } }
        }
      ],
      [
        'a malformed creator ID',
        'creator=Mayor1&bucket=day',
        {
          errors: [],
          properties: {
            creator: { errors: [`Expected a Creator ID, 24 hexadecimal digits.`] }
          }
        }
      ],
      [
        'a missing scope',
        'bucket=day',
        {
          errors: [],
          properties: { creator: { errors: [`A scope is required: creator, a Creator ID.`] } }
        }
      ],
      [
        'an unknown timezone',
        'creator=$creator&bucket=day&timezone=Europe/Atlantis',
        {
          errors: [],
          properties: {
            timezone: {
              errors: [
                `Expected a known IANA timezone name, ex. Europe/Paris, never a bare offset.`
              ]
            }
          }
        }
      ],
      [
        'a bare offset',
        'creator=$creator&bucket=day&timezone=%2B02:00',
        {
          errors: [],
          properties: {
            timezone: {
              errors: [
                `Expected a known IANA timezone name, ex. Europe/Paris, never a bare offset.`
              ]
            }
          }
        }
      ],
      [
        'a timezone MongoDB refuses',
        'creator=$creator&bucket=day&timezone=europe/paris',
        {
          errors: [],
          properties: {
            timezone: {
              errors: [
                `Unknown timezone "europe/paris", expected an IANA timezone name in its exact letter case, ex. Europe/Paris.`
              ]
            }
          }
        }
      ]
    ] as const)(`answers 400 for %s, uncached`, async (_case, query, validation) => {
      const response = await get(query.replace('$creator', creator.id));

      expect(response.statusCode).toBe(400);
      expect(response.headers['cache-control']).toBeUndefined();

      expect(response.json<unknown>()).toEqual({
        statusCode: 400,
        message: `Invalid query`,
        validation
      });
    });

    test(`answers 503 when the database runs out of the time budget, uncached`, async () => {
      const calls: unknown[] = [];

      // MongoDB's expiry, as Prisma reports it, for a database too small to reach it.
      const aggregateRaw = (args: unknown): Promise<never> => {
        calls.push(args);

        return Promise.reject(
          new Prisma.PrismaClientKnownRequestError(
            'Raw query failed. Code: `unknown`. Message: `Kind: Command failed:' +
              ' Error code 50 (MaxTimeMSExpired): operation exceeded time limit`',
            { code: 'P2010', clientVersion: Prisma.prismaVersion.client }
          )
        );
      };

      Object.defineProperty(testApp.prisma, 'view', { value: { aggregateRaw } });

      // The request logger reports a 503 as an error.
      const logError = spyOn(Logger.prototype, 'error').mockReturnValue(undefined);

      try {
        const response = await get(`creator=${creator.id}&bucket=day&metrics=views`);

        expect(response.statusCode).toBe(503);
        expect(response.headers['cache-control']).toBeUndefined();

        expect(response.json<unknown>()).toEqual({
          statusCode: 503,
          message: `This query took longer than the server allows. Ask for fewer metrics or fewer screenshots.`,
          error: 'TimeBudgetExceededError'
        });

        // Under what is left of the request's five seconds.
        expect(calls).toEqual([{ pipeline: expect.any(Array), options: { maxTimeMS: 5000 } }]);
      } finally {
        logError.mockRestore();
      }
    });

    test(`runs the aggregations one after another, each under what is left`, async () => {
      const viewCalls: unknown[] = [];
      const favoriteCalls: unknown[] = [];

      // Each view aggregation takes three seconds of the budget, spent while it runs.
      const viewAggregateRaw = async (args: unknown): Promise<unknown[]> => {
        viewCalls.push(args);

        // The clock moves after a tick, so concurrent aggregations would all read the full budget.
        // Advanced synchronously, this test passes on concurrent code too (checked by reverting).
        await Promise.resolve();

        setSystemTime(new Date(Date.now() + 3000));

        return [];
      };

      const favoriteAggregateRaw = (args: unknown): Promise<unknown[]> => {
        favoriteCalls.push(args);

        return Promise.resolve([]);
      };

      Object.defineProperty(testApp.prisma, 'view', { value: { aggregateRaw: viewAggregateRaw } });

      Object.defineProperty(testApp.prisma, 'favorite', {
        value: { aggregateRaw: favoriteAggregateRaw }
      });

      // The request logger reports a 503 as an error.
      const logError = spyOn(Logger.prototype, 'error').mockReturnValue(undefined);

      try {
        const response = await get(`creator=${creator.id}&bucket=day`);

        expect(response.statusCode).toBe(503);
        expect(response.json<{ error: string }>().error).toBe('TimeBudgetExceededError');

        // Views then unique views; favorites would start with the budget spent.
        expect(viewCalls).toEqual([
          { pipeline: expect.any(Array), options: { maxTimeMS: 5000 } },
          { pipeline: expect.any(Array), options: { maxTimeMS: 2000 } }
        ]);

        expect(favoriteCalls).toEqual([]);
      } finally {
        logError.mockRestore();
      }
    });

    test(`answers 503 in maintenance mode, like the rest of the API`, async () => {
      const { maintenanceMessage } = config.http;

      // The request logger reports a 503 as an error.
      const logError = spyOn(Logger.prototype, 'error').mockReturnValue(undefined);

      Reflect.set(config.http, 'maintenanceMessage', 'true');

      try {
        const response = await get(`creator=${creator.id}&bucket=day`);

        expect(response.statusCode).toBe(503);
      } finally {
        Reflect.set(config.http, 'maintenanceMessage', maintenanceMessage);

        logError.mockRestore();
      }
    });
  });
});
