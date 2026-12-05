import {
  type MiddlewareConsumer,
  Module,
  type NestMiddleware,
  type NestModule,
  ServiceUnavailableException
} from '@nestjs/common';
import { RouterModule } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { SentryModule } from '@sentry/nestjs/setup';
import { StandardError } from './common/standard-error';
import { config } from './config';
import { FastifyLoggerMiddleware } from './fastify';
import { GraphQLModule } from './graphql';
import { RestModule } from './rest';
import { SharedModule } from './shared.module';
import { StatsModule } from './stats';

@Module({
  imports: [
    // No cron under test: jobs would mutate data or reach external services mid-test.
    ...(config.env == 'test' ? [] : [ScheduleModule.forRoot()]),
    SentryModule.forRoot(),
    RouterModule.register([
      { path: 'api/v1', module: RestModule },
      { path: 'api/stats/v1', module: StatsModule }
    ]),
    GraphQLModule.forRoot(),
    SharedModule.forRoot(),
    RestModule,
    StatsModule
  ]
})
export class AppModule implements NestModule {
  public configure(consumer: MiddlewareConsumer): void {
    consumer.apply(FastifyLoggerMiddleware).forRoutes('*');
    consumer.apply(MaintenanceMiddleware).forRoutes('api/*path');
  }
}

class MaintenanceMiddleware implements NestMiddleware {
  public use(_req: unknown, _res: unknown, next: (error?: unknown) => void): void {
    if (config.http.maintenanceMessage != 'false') {
      throw new MaintenanceModeError(config.http.maintenanceMessage);
    }

    next();
  }
}

class MaintenanceModeError extends StandardError {
  public override httpErrorType = ServiceUnavailableException;

  public override readonly isReported = false;

  public constructor(message: string) {
    const explanation = message == 'true' ? `Please check back later.` : message;

    super(`Hall of Fame is not available right now. ${explanation}`);
  }
}
