import { Controller, Get, Inject, Query, Res } from '@nestjs/common';
import { oneLine } from 'common-tags';
import type { FastifyReply } from 'fastify';
import { ZodError, z } from 'zod';
import type { JsonObject } from '../../shared/utils/json';
import { nn } from '../../shared/utils/type-assertion';
import { BadRequestFormatException, ZodParsePipe } from '../pipes';
import { bucketUnits } from './calendar';
import {
  type Metric,
  metricNames,
  SeriesService,
  splitNames,
  TimezoneRejectedError
} from './series.service';

/**
 * The most screenshot IDs one list scope holds, as sent, repeats included.
 */
const SCREENSHOTS_CAP = 250;

const objectIdPattern = /^[\da-f]{24}$/iu;

/**
 * The statistics API's one query: metrics counted per calendar bucket over a scope.
 */
@Controller()
export class SeriesController {
  private static readonly querySchema = z
    .strictObject(
      {
        metrics: z
          .string({ error: `Expected one comma-separated list of: ${metricNames.join(', ')}.` })
          .optional()
          .transform((value, context): readonly Metric[] => {
            if (value == null) {
              return metricNames;
            }

            const words = value.split(',');

            for (const word of words.filter(candidate => !isMetric(candidate))) {
              context.addIssue({
                code: 'custom',
                input: word,
                message: `Unknown metric "${word}", expected any of: ${metricNames.join(', ')}.`
              });
            }

            // A repeated metric counts once, in the order of the response.
            return metricNames.filter(metric => words.includes(metric));
          }),
        creator: z
          .string({ error: `Expected one Creator ID.` })
          .regex(objectIdPattern, { error: `Expected a Creator ID, 24 hexadecimal digits.` })
          .optional(),
        screenshots: z
          .string({ error: `Expected one comma-separated list of screenshot IDs.` })
          .transform((value, context): readonly string[] => {
            const ids = value.split(',');

            if (ids.length > SCREENSHOTS_CAP) {
              context.addIssue({
                code: 'custom',
                input: value,
                message: `Expected at most ${SCREENSHOTS_CAP} screenshot IDs, got ${ids.length}.`
              });
            }

            for (const id of ids.filter(candidate => !objectIdPattern.test(candidate))) {
              context.addIssue({
                code: 'custom',
                input: id,
                message: `Malformed screenshot ID "${id}", expected 24 hexadecimal digits.`
              });
            }

            // A repeated ID counts once; the letter case of hexadecimal digits does not matter.
            return [...new Set(ids.map(id => id.toLowerCase()))];
          })
          .optional(),
        split: z
          .enum(splitNames, { error: `Expected one of: ${splitNames.join(', ')}.` })
          .optional(),
        bucket: z.enum(bucketUnits, {
          error: `Expected one of: ${bucketUnits.join(', ')}.`
        }),
        timezone: z
          .string({ error: `Expected one IANA timezone name, ex. Europe/Paris.` })
          .refine(isTimezone, {
            error: `Expected a known IANA timezone name, ex. Europe/Paris, never a bare offset.`
          })
          .default('UTC'),
        from: z.iso.date({ error: `Expected a calendar date, YYYY-MM-DD.` }).optional(),
        to: z.iso.date({ error: `Expected a calendar date, YYYY-MM-DD.` }).optional()
      },
      {
        error: issue =>
          issue.code == 'unrecognized_keys'
            ? oneLine`
              Unknown parameter(s): ${issue.keys.join(', ')},
              expected any of: metrics, creator, screenshots, split, bucket, timezone, from, to.`
            : undefined
      }
    )
    .refine(query => (query.creator == null) != (query.screenshots == null), {
      error: oneLine`
        Expected exactly one scope: creator, a Creator ID,
        or screenshots, a comma-separated list of screenshot IDs.`,
      // Reported beside the parameters' own errors, so a client fixes them all in one go.
      when: () => true
    })
    .refine(query => query.from == null || query.to == null || query.from <= query.to, {
      error: `Expected a from on or before the to.`,
      path: ['from'],
      // A malformed date fails its format without aborting, so the dates are compared only when
      // both parsed; the comparison still runs beside the other parameters' errors.
      when: ({ issues }) =>
        !issues.some(issue => issue.path?.[0] == 'from' || issue.path?.[0] == 'to')
    });

  @Inject(SeriesService)
  private readonly seriesService!: SeriesService;

  /**
   * Counts the requested metrics per bucket in the query's timezone, from the scope's first event
   * to the current, incomplete bucket, or over the range asked within those.
   */
  @Get('series')
  public async getSeries(
    @Query(new ZodParsePipe(SeriesController.querySchema))
    query: z.infer<typeof SeriesController.querySchema>,
    @Res({ passthrough: true }) reply: FastifyReply
  ): Promise<JsonObject> {
    try {
      const result = await this.seriesService.getSeries({
        metrics: query.metrics,
        scope:
          query.screenshots == null
            ? { kind: 'creator', creatorId: nn(query.creator) }
            : { kind: 'screenshots', screenshotIds: query.screenshots },
        split: query.split,
        bucket: query.bucket,
        timezone: query.timezone,
        from: query.from,
        to: query.to
      });

      // On success only: an error must not stay cached once its cause is gone.
      void reply.header('Cache-Control', 'public, max-age=300');

      return {
        asOf: result.asOf.toISOString(),
        timezone: result.timezone,
        bucket: result.bucket,
        buckets: [...result.buckets],
        series: [...result.series],
        skipped: [...result.skipped]
      };
    } catch (error) {
      if (error instanceof TimezoneRejectedError) {
        // Reported in the validation body, as if the schema had refused it.
        throw new BadRequestFormatException(
          `Invalid query`,
          new ZodError([
            {
              code: 'custom',
              path: ['timezone'],
              input: query.timezone,
              message: oneLine`
                Unknown timezone "${query.timezone}",
                expected an IANA timezone name in its exact letter case, ex. Europe/Paris.`
            }
          ])
        );
      }

      throw error;
    }
  }
}

function isMetric(word: string): word is Metric {
  return (metricNames as readonly string[]).includes(word);
}

/**
 * Whether the runtime knows a timezone name, aliases included, refusing a bare UTC offset, which
 * `Intl` accepts as well.
 */
function isTimezone(name: string): boolean {
  if (/^[+-]/u.test(name)) {
    return false;
  }

  try {
    // oxlint-disable-next-line no-new - the constructor is the check, it throws on an unknown name
    new Intl.DateTimeFormat('en-US', { timeZone: name });

    return true;
  } catch {
    return false;
  }
}
