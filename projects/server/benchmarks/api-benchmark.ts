/**
 * Times the public API calls a client makes, through a local server started by this script, on the
 * database `HOF_DATABASE_URL` names.
 * Both steps only read: `resolve` runs aggregations, and `measure` runs the server with its crons
 * off and sends only unauthenticated `GET`s, which write nothing.
 * The one exception is the server's boot, which sends `createIndexes` for the usage events' TTL
 * index, and drops and rebuilds it if the tree's retention differs from the database's: run
 * `measure` only from a tree whose `UsageController` retention is the deployed one.
 *
 * - `resolve` picks the scopes to measure and prints them as JSON, to keep as the input of every
 *   later run.
 * - `measure <scopes.json>` starts the server, times each scope's calls, and prints a table. With
 *   `--base-url <url>`, it times a running server there instead, such as a deployed one behind its
 *   proxy, and starts none.
 *
 * Against production, run both through `mise -E remote benchmark:api <step>`, on a pinned CPU
 * clock.
 */

import assert from 'node:assert/strict';
import { parseArgs, promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { HttpStatus } from '@nestjs/common';
import { filesize } from 'filesize';
import { MongoClient, type ObjectId } from 'mongodb';
import { iconsole } from '../../shared/iconsole';
import { nn, unreachable } from '../../shared/utils/type-assertion';
import { config } from '../config';

/**
 * A set of screenshots whose calls are measured, recorded with what the counters said of it when it
 * was resolved: a creator's, one screenshot, or a list of screenshots.
 */
type Scope = Readonly<
  { label: string; screenshots: number; views: number } & (
    | { kind: 'creator' | 'screenshot'; id: string }
    | { kind: 'list'; ids: readonly string[] }
  )
>;

interface Call {
  readonly name: string;
  readonly path: string;
}

interface Measurement {
  readonly scope: Scope;
  readonly call: Call;
  /**
   * The first run's status, a 503 being the statistics API's answer over its time budget.
   */
  readonly status: number;
  readonly coldMs: number;
  readonly warmMs: readonly number[];
  readonly rawBytes: number;
  readonly gzipBytes: number;
}

interface CreatorTotals {
  readonly _id: ObjectId;
  readonly screenshots: number;
  readonly views: number;
}

interface ScreenshotCounters {
  readonly _id: ObjectId;
  readonly viewsCount: number;
  readonly showcasedModId?: number | null;
}

/**
 * A call slower than this on its first run counts as heavy, and is repeated fewer times so the
 * database under test carries it only a few times.
 */
const HEAVY_CALL_MS = 1000;

const WARM_RUNS = { light: 9, heavy: 3 } as const;

const SERVER_PORT = 4280;

const SERVER_READY_TIMEOUT_MS = 120_000;

const SERVER_POLL_INTERVAL_MS = 500;

const P99 = 0.99;

/**
 * The statistics API's cap on a list of screenshots, the size of the heaviest list it allows.
 */
const LIST_SIZE = 250;

const SERIES_TIMEZONE = 'Europe/Paris';

const RANGE_DAYS = 30;

const DAY_MS = 86_400_000;

/**
 * The first date of a ranged query, in the series' timezone: the `en-CA` locale formats a date as
 * `YYYY-MM-DD`.
 */
const rangeFrom = new Intl.DateTimeFormat('en-CA', { timeZone: SERIES_TIMEZONE }).format(
  Date.now() - RANGE_DAYS * DAY_MS
);

const localUrl = `http://127.0.0.1:${SERVER_PORT}`;

const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: { 'base-url': { type: 'string' } }
});

/**
 * The running server `--base-url` names; absent, `measure` starts one on {@link localUrl}.
 */
const remoteUrl = options['base-url'];

const baseUrl = remoteUrl ?? localUrl;

const [step, scopesPath] = positionals;

if (step == 'resolve') {
  iconsole.log(JSON.stringify(await resolveScopes(), null, 2));
} else if (step == 'measure' && scopesPath) {
  const scopes = (await Bun.file(scopesPath).json()) as Scope[];

  await measureScopes(scopes);
} else {
  iconsole.error(`Usage: api-benchmark.ts resolve | measure [--base-url <url>] <scopes.json>`);

  process.exitCode = 1;
}

/**
 * Resolves the scopes from the screenshots' view counters, which avoids scanning the views: the
 * most-viewed creator, the creator with the most screenshots, a creator at the 99th percentile of
 * views, a median creator by views, the most-viewed screenshot, and the list of the most-viewed
 * screenshots the statistics API allows.
 * Percentiles are taken over the creators with at least one screenshot.
 */
async function resolveScopes(): Promise<Scope[]> {
  const client = new MongoClient(config.databaseUrl);

  try {
    const db = client.db();

    const creators = await db
      .collection('screenshots')
      .aggregate<CreatorTotals>([
        {
          $group: {
            _id: '$creatorId',
            screenshots: { $sum: 1 },
            views: { $sum: '$viewsCount' }
          }
        },
        { $sort: { views: 1, _id: 1 } }
      ])
      .toArray();

    const mostViewedScreenshots = await db
      .collection<ScreenshotCounters>('screenshots')
      // oxlint-disable-next-line unicorn/no-array-method-this-argument - MongoDB's find, no array
      .find({}, { projection: { viewsCount: 1, showcasedModId: 1 } })
      .sort({ viewsCount: -1, _id: 1 })
      .limit(LIST_SIZE)
      .toArray();

    const [screenshot] = mostViewedScreenshots;

    assert(screenshot && creators.length, `The database holds no screenshot.`);

    // The single-screenshot route fetches a showcased mod missing from the cache and stores it,
    // which would write to the database under test.
    if (screenshot.showcasedModId != null) {
      const mod = await db
        .collection('mods')
        .findOne({ paradoxModId: screenshot.showcasedModId }, { projection: { _id: 1 } });

      assert(mod, `The most-viewed screenshot's showcased mod is not cached.`);
    }

    const mostViewed = nn(creators.at(-1));

    const mostScreenshots = creators.reduce((best, creator) =>
      creator.screenshots > best.screenshots ? creator : best
    );

    // The creator at the 99th percentile may be one already picked, the nearest other one below it
    // stands in, so no scope is measured twice.
    const p99 = nn(
      creators
        .slice(0, Math.ceil(creators.length * P99))
        .findLast(creator => creator != mostViewed && creator != mostScreenshots)
    );

    return [
      creatorScope(`Most-viewed creator`, mostViewed),
      creatorScope(`Creator with the most screenshots`, mostScreenshots),
      creatorScope(`p99 creator by views`, p99),
      creatorScope(`Median creator by views`, nn(creators[Math.floor((creators.length - 1) / 2)])),
      {
        label: `Most-viewed screenshot`,
        kind: 'screenshot',
        id: screenshot._id.toHexString(),
        screenshots: 1,
        views: screenshot.viewsCount
      },
      {
        label: `${mostViewedScreenshots.length} most-viewed screenshots`,
        kind: 'list',
        ids: mostViewedScreenshots.map(({ _id }) => _id.toHexString()),
        screenshots: mostViewedScreenshots.length,
        views: mostViewedScreenshots.reduce((sum, { viewsCount }) => sum + viewsCount, 0)
      }
    ];
  } finally {
    await client.close();
  }
}

function creatorScope(label: string, totals: CreatorTotals): Scope {
  return {
    label,
    kind: 'creator',
    id: totals._id.toHexString(),
    screenshots: totals.screenshots,
    views: totals.views
  };
}

/**
 * Measures every scope's calls and prints the table, also when a call fails midway, so the rows the
 * database under test already paid for are kept.
 */
async function measureScopes(scopes: readonly Scope[]): Promise<void> {
  const server = remoteUrl == null ? await startServer() : undefined;

  const measurements: Measurement[] = [];

  try {
    for (const scope of scopes) {
      for (const call of callsOf(scope)) {
        iconsole.error(`Measuring "${call.name}" on ${scope.label}...`);

        // oxlint-disable-next-line no-await-in-loop - one call at a time, or they skew each other
        measurements.push(await measureCall(scope, call));
      }
    }
  } finally {
    server?.kill('SIGTERM');

    await server?.exited;

    // After the server's exit, so its inherited stdout cannot cut the table.
    iconsole.log(formatTable(measurements));
  }
}

/**
 * The calls measured on a scope: REST v1's raw rows, and the statistics API's series for the same
 * views and likes, all three metrics by day.
 */
function callsOf(scope: Scope): Call[] {
  switch (scope.kind) {
    case 'creator': {
      return [
        {
          name: `REST v1 raw rows`,
          path: `/api/v1/screenshots?creatorId=${scope.id}&views=true&favorites=true`
        },
        { name: `Series`, path: seriesPath({ creator: scope.id }) },
        {
          name: `Series, split per screenshot`,
          path: seriesPath({ creator: scope.id, split: 'screenshot' })
        },
        {
          name: `Series, last ${RANGE_DAYS} days`,
          path: seriesPath({ creator: scope.id, from: rangeFrom })
        }
      ];
    }
    case 'screenshot': {
      return [
        {
          name: `REST v1 raw rows`,
          path: `/api/v1/screenshots/${scope.id}?views=true&favorites=true`
        },
        { name: `Series`, path: seriesPath({ screenshots: scope.id }) }
      ];
    }
    case 'list': {
      return [
        {
          name: `Series, split per screenshot`,
          path: seriesPath({ screenshots: scope.ids.join(','), split: 'screenshot' })
        }
      ];
    }
    default: {
      return unreachable(scope);
    }
  }
}

function seriesPath(params: Readonly<Record<string, string>>): string {
  const query = new URLSearchParams({ ...params, bucket: 'day', timezone: SERIES_TIMEZONE });

  return `/api/stats/v1/series?${query}`;
}

/**
 * Runs the call once cold, then repeats it warm, each time reading the whole body: the time covers
 * the database, Prisma, serialization, and the transfer to this script, a deployed server's proxy
 * and compression included; the sizes are the body's, decompressed.
 */
async function measureCall(scope: Scope, call: Call): Promise<Measurement> {
  const cold = await timeCall(call);

  const warmRuns = cold.ms > HEAVY_CALL_MS ? WARM_RUNS.heavy : WARM_RUNS.light;

  const warmMs: number[] = [];

  for (let i = 0; i < warmRuns; i++) {
    // oxlint-disable-next-line no-await-in-loop - one call at a time, or they skew each other
    const warm = await timeCall(call);

    warmMs.push(warm.ms);
  }

  const gzipped = await promisify(gzip)(cold.body);

  return {
    scope,
    call,
    status: cold.status,
    coldMs: cold.ms,
    warmMs,
    rawBytes: cold.body.byteLength,
    gzipBytes: gzipped.byteLength
  };
}

/**
 * @throws {AssertionError} On any answer but a success, or the statistics API's 503 over its time
 *   budget, which is a measurement too.
 */
async function timeCall(
  call: Call
): Promise<{ status: number; ms: number; body: Uint8Array<ArrayBuffer> }> {
  const start = performance.now();

  const response = await fetch(`${baseUrl}${call.path}`);

  const body = await response.bytes();

  const ms = performance.now() - start;

  assert(
    // oxlint-disable-next-line typescript/no-unsafe-enum-comparison - fetch status number vs enum
    response.ok || response.status == HttpStatus.SERVICE_UNAVAILABLE,
    `${call.path} answered ${response.status}.`
  );

  return { status: response.status, ms, body };
}

/**
 * Starts the server on the loopback, with its crons off (`NODE_ENV=test` leaves the scheduler out)
 * so it writes nothing to the database, and with Discord and Sentry off.
 */
async function startServer(): Promise<Bun.Subprocess> {
  const server = Bun.spawn(['bun', 'projects/server/main.ts'], {
    env: {
      // oxlint-disable-next-line node/no-process-env - the server reads its whole config from it
      ...process.env,
      NODE_ENV: 'test',
      HOF_HTTP_ADDRESS: '127.0.0.1',
      HOF_HTTP_PORT: String(SERVER_PORT),
      HOF_DISCORD_BOT_TOKEN: 'disabled',
      HOF_SENTRY_DSN: 'disabled',
      HOF_SENTRY_MOD_DSN: 'disabled',
      TF_CPP_MIN_LOG_LEVEL: '1'
    },
    stdout: 'inherit',
    stderr: 'inherit'
  });

  const deadline = performance.now() + SERVER_READY_TIMEOUT_MS;

  // An unknown screenshot answers 404 as soon as the server listens, and reads nothing.
  while (performance.now() < deadline) {
    assert(server.exitCode == null, `The server exited with code ${server.exitCode}.`);

    try {
      // oxlint-disable-next-line no-await-in-loop - polling
      const response = await fetch(`${localUrl}/api/v1/screenshots/000000000000000000000000`);

      // oxlint-disable-next-line typescript/no-unsafe-enum-comparison - fetch status number vs enum
      if (response.status == HttpStatus.NOT_FOUND) {
        return server;
      }
    } catch {
      // Not listening yet.
    }

    // oxlint-disable-next-line no-await-in-loop - polling
    await Bun.sleep(SERVER_POLL_INTERVAL_MS);
  }

  server.kill('SIGTERM');

  throw new Error(`The server did not answer within ${SERVER_READY_TIMEOUT_MS} ms.`);
}

function formatTable(measurements: readonly Measurement[]): string {
  const rows = measurements.map(({ scope, call, status, coldMs, warmMs, rawBytes, gzipBytes }) => [
    scope.label,
    scope.kind == 'list' ? `${scope.ids.length} IDs` : `\`${scope.id}\``,
    String(scope.screenshots),
    String(scope.views),
    call.name,
    String(status),
    formatMs(coldMs),
    formatMs(median(warmMs)),
    formatMs(Math.max(...warmMs)),
    String(warmMs.length),
    filesize(rawBytes, { round: 1 }),
    filesize(gzipBytes, { round: 1 })
  ]);

  const header = [
    `Scope`,
    `ID`,
    `Screenshots`,
    `Views`,
    `Call`,
    `Status`,
    `First run`,
    `Warm median`,
    `Warm max`,
    `Warm runs`,
    `Raw`,
    `Gzip`
  ];

  return [header, header.map(() => '---'), ...rows].map(row => `| ${row.join(' | ')} |`).join('\n');
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b);

  const middle = Math.floor(sorted.length / 2);

  return sorted.length % 2 ? nn(sorted[middle]) : (nn(sorted[middle - 1]) + nn(sorted[middle])) / 2;
}

function formatMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}
