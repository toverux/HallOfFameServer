import { Controller, Get, Inject, Query, Res } from '@nestjs/common';
import { oneLine } from 'common-tags';
import type { FastifyReply } from 'fastify';
import { ZodError, z } from 'zod';
import type { JsonObject } from '../../shared/utils/json';
import { BadRequestFormatException, ZodParsePipe } from '../pipes';
import { bucketUnits } from './calendar';
import { type Metric, metricNames, SeriesService, TimezoneRejectedError } from './series.service';

/**
 * The statistics API's one query: metrics counted per calendar bucket over a scope.
 */
@Controller()
export class SeriesController {
  private static readonly querySchema = z.strictObject(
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
        .string({
          error: issue =>
            issue.input == null
              ? `A scope is required: creator, a Creator ID.`
              : `Expected one Creator ID.`
        })
        .regex(/^[\da-f]{24}$/iu, { error: `Expected a Creator ID, 24 hexadecimal digits.` }),
      bucket: z.enum(bucketUnits, {
        error: `Expected one of: ${bucketUnits.join(', ')}.`
      }),
      timezone: z
        .string({ error: `Expected one IANA timezone name, ex. Europe/Paris.` })
        .refine(isTimezone, {
          error: `Expected a known IANA timezone name, ex. Europe/Paris, never a bare offset.`
        })
        .default('UTC')
    },
    {
      error: issue =>
        issue.code == 'unrecognized_keys'
          ? oneLine`
            Unknown parameter(s): ${issue.keys.join(', ')},
            expected any of: metrics, creator, bucket, timezone.`
          : undefined
    }
  );

  @Inject(SeriesService)
  private readonly seriesService!: SeriesService;

  /**
   * Counts the requested metrics per bucket in the query's timezone, from the scope's first event
   * to the current, incomplete bucket.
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
        creatorId: query.creator,
        bucket: query.bucket,
        timezone: query.timezone
      });

      // On success only: an error must not stay cached once its cause is gone.
      void reply.header('Cache-Control', 'public, max-age=300');

      return {
        asOf: result.asOf.toISOString(),
        timezone: result.timezone,
        bucket: result.bucket,
        buckets: [...result.buckets],
        series: result.series.map(entry => ({ ...entry })),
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
