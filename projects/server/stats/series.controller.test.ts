import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { Logger } from '@nestjs/common';
import * as sentry from '@sentry/bun';
import { type Creator, Prisma, type Screenshot } from '#prisma-lib/client';
import { nn } from '../../shared/utils/type-assertion';
import { config } from '../config';
import { createCreator, createFavorite, createScreenshot, createView } from '../testing/factories';
import { createTestApp, type TestApp } from '../testing/test-app';

const now = new Date('2026-12-05T10:31:07Z');

const expectedScopeError = `Expected exactly one scope: creator, a Creator ID, or screenshots, a comma-separated list of screenshot IDs.`;

type Metric = 'views' | 'uniqueViews' | 'favorites';

const metrics: readonly Metric[] = ['views', 'uniqueViews', 'favorites'];

interface SeriesBody {
  readonly buckets: readonly string[];
  readonly series: readonly SeriesEntry[];
}

interface SeriesEntry extends Readonly<Partial<Record<Metric, readonly number[]>>> {
  readonly screenshot?: string;
  readonly city?: Readonly<{ name: string; creator: string; screenshots: readonly string[] }>;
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

    async function bodyOf(query: string): Promise<SeriesBody> {
      const response = await get(query);

      expect(response.statusCode).toBe(200);

      return response.json<SeriesBody>();
    }

    /**
     * The counts of one metric, keyed by bucket and without the empty buckets.
     */
    async function countsOf(query: string, metric: Metric): Promise<Record<string, number>> {
      const { buckets, series } = await bodyOf(query);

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

    test(`counts a list of screenshots across creators, skipping unknown IDs`, async () => {
      const otherCreatorsScreenshot = await createScreenshot(testApp.prisma, viewer);
      const unlistedScreenshot = await createScreenshot(testApp.prisma, creator);
      const unknownId = '0123456789abcdef01234567';

      await viewAt('2026-12-03T10:00:00Z');
      await viewAt('2026-12-04T10:00:00Z', creator, otherCreatorsScreenshot);
      await viewAt('2026-12-04T11:00:00Z', viewer, unlistedScreenshot);

      // Repeated IDs count once, known or not, in any letter case.
      const list = [
        screenshot.id,
        unknownId,
        otherCreatorsScreenshot.id,
        screenshot.id.toUpperCase(),
        unknownId
      ];

      const response = await get(`screenshots=${list.join(',')}&bucket=day&metrics=views`);

      expect(response.statusCode).toBe(200);

      expect(response.json<unknown>()).toEqual({
        asOf: now.toISOString(),
        timezone: 'UTC',
        bucket: 'day',
        buckets: ['2026-12-03', '2026-12-04', '2026-12-05'],
        series: [{ views: [1, 1, 0] }],
        skipped: [unknownId]
      });
    });

    test(`answers like a scope with no event for a list of unknown IDs only`, async () => {
      const unknownId = '0123456789abcdef01234567';

      const response = await get(`screenshots=${unknownId}&bucket=day`);

      expect(response.statusCode).toBe(200);

      expect(response.json<unknown>()).toEqual({
        asOf: now.toISOString(),
        timezone: 'UTC',
        bucket: 'day',
        buckets: [],
        series: [{ views: [], uniqueViews: [], favorites: [] }],
        skipped: [unknownId]
      });
    });

    test(`splits per screenshot, oldest upload first, those with no event included`, async () => {
      const author = await createCreator(testApp.prisma);

      const newer = await createScreenshot(testApp.prisma, author, {
        createdAt: new Date('2026-11-02T00:00:00Z')
      });

      const older = await createScreenshot(testApp.prisma, author, {
        createdAt: new Date('2026-11-01T00:00:00Z')
      });

      const unseen = await createScreenshot(testApp.prisma, author, {
        createdAt: new Date('2026-11-03T00:00:00Z')
      });

      await viewAt('2026-12-04T10:00:00Z', viewer, newer);
      await viewAt('2026-12-05T10:00:00Z', viewer, older);

      const expected = {
        asOf: now.toISOString(),
        timezone: 'UTC',
        bucket: 'day',
        buckets: ['2026-12-04', '2026-12-05'],
        series: [
          { screenshot: older.id, views: [0, 1] },
          { screenshot: newer.id, views: [1, 0] },
          { screenshot: unseen.id, views: [0, 0] }
        ],
        skipped: []
      };

      const byCreator = await get(`creator=${author.id}&split=screenshot&bucket=day&metrics=views`);

      expect(byCreator.statusCode).toBe(200);
      expect(byCreator.json<unknown>()).toEqual(expected);

      // A list's order is not the response's.
      const byList = await get(
        `screenshots=${unseen.id},${newer.id},${older.id}&split=screenshot&bucket=day&metrics=views`
      );

      expect(byList.statusCode).toBe(200);
      expect(byList.json<unknown>()).toEqual(expected);
    });

    describe('split per city', () => {
      let author: Creator;
      let firstAzure: Screenshot;
      let secondAzure: Screenshot;
      let lowercaseAzure: Screenshot;
      let othersAzure: Screenshot;

      beforeEach(async () => {
        author = await createCreator(testApp.prisma);

        firstAzure = await createScreenshot(testApp.prisma, author, {
          cityName: 'Port Azure',
          createdAt: new Date('2026-11-02T00:00:00Z')
        });

        lowercaseAzure = await createScreenshot(testApp.prisma, author, {
          cityName: 'port azure',
          createdAt: new Date('2026-11-01T00:00:00Z')
        });

        secondAzure = await createScreenshot(testApp.prisma, author, {
          cityName: 'Port Azure',
          createdAt: new Date('2026-11-03T00:00:00Z')
        });

        othersAzure = await createScreenshot(testApp.prisma, viewer, {
          cityName: 'Port Azure',
          createdAt: new Date('2026-10-01T00:00:00Z')
        });

        await viewAt('2026-12-04T10:00:00Z', viewer, firstAzure);
        await viewAt('2026-12-05T10:00:00Z', viewer, secondAzure);
        await viewAt('2026-12-05T11:00:00Z', creator, secondAzure);

        await createFavorite(testApp.prisma, lowercaseAzure, viewer, {
          favoritedAt: new Date('2026-12-05T12:00:00Z')
        });
      });

      test(`groups one creator's screenshots of exactly the same name`, async () => {
        const response = await get(`creator=${author.id}&split=city&bucket=day`);

        expect(response.statusCode).toBe(200);

        expect(response.json<unknown>()).toEqual({
          asOf: now.toISOString(),
          timezone: 'UTC',
          bucket: 'day',
          buckets: ['2026-12-04', '2026-12-05'],
          // Ordered by their first upload.
          series: [
            {
              city: { name: 'port azure', creator: author.id, screenshots: [lowercaseAzure.id] },
              views: [0, 0],
              uniqueViews: [0, 0],
              favorites: [0, 1]
            },
            {
              city: {
                name: 'Port Azure',
                creator: author.id,
                screenshots: [firstAzure.id, secondAzure.id]
              },
              views: [1, 2],
              uniqueViews: [1, 2],
              favorites: [0, 0]
            }
          ],
          skipped: []
        });
      });

      test(`labels a list's city with the listed screenshots only`, async () => {
        const response = await get(
          `screenshots=${firstAzure.id},${othersAzure.id}&split=city&bucket=day&metrics=views`
        );

        expect(response.statusCode).toBe(200);

        expect(response.json<unknown>()).toEqual({
          asOf: now.toISOString(),
          timezone: 'UTC',
          bucket: 'day',
          buckets: ['2026-12-04', '2026-12-05'],
          series: [
            {
              city: { name: 'Port Azure', creator: viewer.id, screenshots: [othersAzure.id] },
              views: [0, 0]
            },
            {
              city: { name: 'Port Azure', creator: author.id, screenshots: [firstAzure.id] },
              views: [1, 0]
            }
          ],
          skipped: []
        });
      });
    });

    test(`sums the split series into the city's and the unsplit one`, async () => {
      const author = await createCreator(testApp.prisma);
      const otherViewer = await createCreator(testApp.prisma);

      const screenshots = [
        await createScreenshot(testApp.prisma, author, { cityName: 'Port Azure' }),
        await createScreenshot(testApp.prisma, author, { cityName: 'Port Azure' }),
        await createScreenshot(testApp.prisma, author, { cityName: 'Lone Pine' })
      ];

      // The Sunday before and three days of the week of 2026-11-30, in Paris.
      const dates = [
        '2026-11-29T22:30:00Z',
        '2026-11-30T10:00:00Z',
        '2026-12-02T10:00:00Z',
        '2026-12-05T08:00:00Z'
      ];

      for (const [index, shot] of screenshots.entries()) {
        for (const [dateIndex, date] of dates.entries()) {
          // oxlint-disable-next-line no-await-in-loop - sequential inserts
          await viewAt(date, viewer, shot);

          if ((index + dateIndex) % 2 == 0) {
            // oxlint-disable-next-line no-await-in-loop - sequential inserts
            await viewAt(date, otherViewer, shot);
          }
        }
      }

      for (const [index, by, at] of [
        [0, viewer, '2026-11-30T12:00:00Z'],
        [2, otherViewer, '2026-12-02T12:00:00Z'],
        [1, viewer, '2026-12-05T09:00:00Z']
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop - sequential inserts
        await createFavorite(testApp.prisma, nn(screenshots[index]), by, {
          favoritedAt: new Date(at)
        });
      }

      const query = `creator=${author.id}&bucket=week&timezone=Europe/Paris`;

      const unsplit = await bodyOf(query);
      const perScreenshot = await bodyOf(`${query}&split=screenshot`);
      const perCity = await bodyOf(`${query}&split=city`);

      expect(unsplit.buckets).toEqual(['2026-11-23', '2026-11-30']);
      expect(perScreenshot.buckets).toEqual(unsplit.buckets);
      expect(perCity.buckets).toEqual(unsplit.buckets);

      expect(unsplit.series).toEqual([{ views: [5, 13], uniqueViews: [5, 1], favorites: [0, 3] }]);

      function sumOf(entries: readonly SeriesEntry[], metric: Metric): readonly number[] {
        return unsplit.buckets.map((_bucket, index) =>
          entries.reduce((sum, entry) => sum + nn(entry[metric]?.[index]), 0)
        );
      }

      for (const metric of metrics) {
        expect(sumOf(perScreenshot.series, metric)).toEqual(nn(unsplit.series[0]?.[metric]));

        for (const city of perCity.series) {
          const cityScreenshots = perScreenshot.series.filter(entry =>
            city.city?.screenshots.includes(nn(entry.screenshot))
          );

          expect(cityScreenshots).not.toBeEmpty();
          expect(sumOf(cityScreenshots, metric)).toEqual(nn(city[metric]));
        }
      }
    });

    test(`snaps from and to outward to the buckets holding them`, async () => {
      await viewAt('2026-11-04T10:00:00Z');
      // The day after `to`, in the same week.
      await viewAt('2026-11-25T10:00:00Z');

      const midWeek = await get(
        `creator=${creator.id}&bucket=week&metrics=views&from=2026-11-11&to=2026-11-25`
      );

      expect(midWeek.statusCode).toBe(200);

      expect(midWeek.json<unknown>()).toEqual({
        asOf: now.toISOString(),
        timezone: 'UTC',
        bucket: 'week',
        buckets: ['2026-11-09', '2026-11-16', '2026-11-23'],
        series: [{ views: [0, 0, 1] }],
        skipped: []
      });

      // A `to` on a bucket's first day leaves that bucket out.
      const onMonday = await get(
        `creator=${creator.id}&bucket=week&metrics=views&from=2026-11-11&to=2026-11-23`
      );

      expect(onMonday.statusCode).toBe(200);

      expect(onMonday.json<unknown>()).toEqual({
        asOf: now.toISOString(),
        timezone: 'UTC',
        bucket: 'week',
        buckets: ['2026-11-09', '2026-11-16'],
        series: [{ views: [0, 0] }],
        skipped: []
      });
    });

    test(`answers a range as the same buckets of the whole history, across DST`, async () => {
      const otherViewer = await createCreator(testApp.prisma);

      // Before the range, so the viewer's views in it are not unique.
      await viewAt('2026-10-20T10:00:00Z');
      await viewAt('2026-10-24T21:30:00Z');
      await viewAt('2026-10-25T00:30:00Z', otherViewer);
      await viewAt('2026-10-25T01:30:00Z');
      await viewAt('2026-10-25T22:59:59Z', otherViewer);
      await viewAt('2026-10-25T23:00:00Z');
      await viewAt('2026-10-27T12:00:00Z', otherViewer);

      await createFavorite(testApp.prisma, screenshot, viewer, {
        favoritedAt: new Date('2026-10-25T01:00:00Z')
      });

      const query = `creator=${creator.id}&bucket=day&timezone=Europe/Paris`;

      const whole = await bodyOf(query);
      const ranged = await bodyOf(`${query}&from=2026-10-24&to=2026-10-27`);

      const start = whole.buckets.indexOf('2026-10-24');

      expect(ranged.buckets).toEqual(['2026-10-24', '2026-10-25', '2026-10-26']);
      expect(ranged.buckets).toEqual(whole.buckets.slice(start, start + 3));

      for (const metric of metrics) {
        expect(ranged.series[0]?.[metric]).toEqual(
          whole.series[0]?.[metric]?.slice(start, start + 3)
        );
      }

      expect(ranged.series[0]).toEqual({
        views: [1, 3, 1],
        uniqueViews: [0, 1, 0],
        favorites: [0, 1, 0]
      });
    });

    test(`keeps a unique view on its pair's first-ever view, whatever the range`, async () => {
      await viewAt('2026-12-01T10:00:00Z');
      await viewAt('2026-12-03T10:00:00Z');

      const response = await get(`creator=${creator.id}&bucket=day&from=2026-12-02`);

      expect(response.statusCode).toBe(200);

      expect(response.json<unknown>()).toEqual({
        asOf: now.toISOString(),
        timezone: 'UTC',
        bucket: 'day',
        buckets: ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'],
        series: [{ views: [0, 1, 0, 0], uniqueViews: [0, 0, 0, 0], favorites: [0, 0, 0, 0] }],
        skipped: []
      });
    });

    test(`clamps a range to the first event of the metrics asked and to now`, async () => {
      await viewAt('2026-12-03T10:00:00Z');

      await createFavorite(testApp.prisma, screenshot, viewer, {
        favoritedAt: new Date('2026-12-01T10:00:00Z')
      });

      const response = await get(
        `creator=${creator.id}&bucket=day&metrics=views&from=2026-01-01&to=2027-01-01`
      );

      expect(response.statusCode).toBe(200);

      // The last bucket is the current one.
      expect(response.json<unknown>()).toEqual({
        asOf: now.toISOString(),
        timezone: 'UTC',
        bucket: 'day',
        buckets: ['2026-12-03', '2026-12-04', '2026-12-05'],
        series: [{ views: [1, 0, 0] }],
        skipped: []
      });
    });

    test(`ends the series before the current bucket when to says so`, async () => {
      await viewAt('2026-12-03T10:00:00Z');

      const response = await get(`creator=${creator.id}&bucket=day&to=2026-12-05`);

      expect(response.statusCode).toBe(200);

      expect(response.json<unknown>()).toEqual({
        asOf: now.toISOString(),
        timezone: 'UTC',
        bucket: 'day',
        buckets: ['2026-12-03', '2026-12-04'],
        series: [{ views: [1, 0], uniqueViews: [1, 0], favorites: [0, 0] }],
        skipped: []
      });
    });

    test.each([
      ['before the first event', 'to=2026-12-03'],
      ['after now', 'from=2026-12-06'],
      ['empty', 'from=2026-12-04&to=2026-12-04']
    ] as const)(`answers like a scope with no event for a range %s`, async (_case, range) => {
      await viewAt('2026-12-03T10:00:00Z');

      const response = await get(
        `creator=${creator.id}&split=screenshot&bucket=day&metrics=views&${range}`
      );

      expect(response.statusCode).toBe(200);

      expect(response.json<unknown>()).toEqual({
        asOf: now.toISOString(),
        timezone: 'UTC',
        bucket: 'day',
        buckets: [],
        series: [{ screenshot: screenshot.id, views: [] }],
        skipped: []
      });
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
        'creator=$creator&bucket=day&group=city',
        {
          errors: [
            `Unknown parameter(s): group, expected any of: metrics, creator, screenshots, split, bucket, timezone, from, to.`
          ]
        }
      ],
      [
        'an unknown split',
        'creator=$creator&bucket=day&split=creator',
        {
          errors: [],
          properties: { split: { errors: [`Expected one of: screenshot, city.`] } }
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
      ['a missing scope', 'bucket=day', { errors: [expectedScopeError] }],
      [
        'both scopes',
        'creator=$creator&screenshots=$screenshot&bucket=day',
        { errors: [expectedScopeError] }
      ],
      [
        'a malformed screenshot ID',
        'screenshots=$screenshot,PortAzure&bucket=day',
        {
          errors: [],
          properties: {
            screenshots: {
              errors: [`Malformed screenshot ID "PortAzure", expected 24 hexadecimal digits.`]
            }
          }
        }
      ],
      [
        'an empty list of screenshots',
        'screenshots=&bucket=day',
        {
          errors: [],
          properties: {
            screenshots: {
              errors: [`Malformed screenshot ID "", expected 24 hexadecimal digits.`]
            }
          }
        }
      ],
      [
        'a list of screenshots over the cap',
        `screenshots=${Array.from({ length: 251 }, () => '0123456789abcdef01234567').join(',')}&bucket=day`,
        {
          errors: [],
          properties: {
            screenshots: { errors: [`Expected at most 250 screenshot IDs, got 251.`] }
          }
        }
      ],
      [
        'a malformed date',
        'creator=$creator&bucket=day&from=5/12/2026',
        {
          errors: [],
          properties: { from: { errors: [`Expected a calendar date, YYYY-MM-DD.`] } }
        }
      ],
      [
        'a malformed from beside a to',
        'creator=$creator&bucket=day&from=5/12/2026&to=2026-12-01',
        {
          errors: [],
          properties: { from: { errors: [`Expected a calendar date, YYYY-MM-DD.`] } }
        }
      ],
      [
        'a date missing from the calendar',
        'creator=$creator&bucket=day&from=2026-12-01&to=2026-02-29',
        {
          errors: [],
          properties: { to: { errors: [`Expected a calendar date, YYYY-MM-DD.`] } }
        }
      ],
      [
        'a from after the to',
        'creator=$creator&bucket=day&from=2026-12-02&to=2026-12-01',
        {
          errors: [],
          properties: { from: { errors: [`Expected a from on or before the to.`] } }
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
      const response = await get(
        query.replace('$creator', creator.id).replace('$screenshot', screenshot.id)
      );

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

      const captureException = spyOn(sentry, 'captureException');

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

        // An expected answer to a heavy query, not a fault of the server.
        expect(captureException).not.toHaveBeenCalled();
      } finally {
        logError.mockRestore();
        captureException.mockRestore();
      }
    });

    test(`runs the aggregations side by side, each under what is left`, async () => {
      const viewCalls: unknown[] = [];
      const favoriteCalls: unknown[] = [];

      // Each view aggregation takes three seconds of the budget, spent while it runs.
      const viewAggregateRaw = async (args: unknown): Promise<unknown[]> => {
        viewCalls.push(args);

        // The clock moves after a tick, so aggregations run one after another would read less.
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

      const response = await get(`creator=${creator.id}&bucket=day`);

      expect(response.statusCode).toBe(200);

      // Views, unique views, and favorites all start before any of them spends time.
      expect(viewCalls).toEqual([
        { pipeline: expect.any(Array), options: { maxTimeMS: 5000 } },
        { pipeline: expect.any(Array), options: { maxTimeMS: 5000 } }
      ]);

      expect(favoriteCalls).toEqual([
        { pipeline: expect.any(Array), options: { maxTimeMS: 5000 } }
      ]);
    });

    test(`answers 503 in maintenance mode, like the rest of the API`, async () => {
      const { maintenanceMessage } = config.http;

      // The request logger reports a 503 as an error.
      const logError = spyOn(Logger.prototype, 'error').mockReturnValue(undefined);

      const captureException = spyOn(sentry, 'captureException');

      Reflect.set(config.http, 'maintenanceMessage', 'true');

      try {
        const response = await get(`creator=${creator.id}&bucket=day`);

        expect(response.statusCode).toBe(503);
        expect(captureException).not.toHaveBeenCalled();
      } finally {
        Reflect.set(config.http, 'maintenanceMessage', maintenanceMessage);

        logError.mockRestore();
        captureException.mockRestore();
      }
    });
  });
});
