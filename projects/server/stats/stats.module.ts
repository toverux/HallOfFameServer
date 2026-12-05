import { Module } from '@nestjs/common';
import { SeriesController } from './series.controller';
import { SeriesService } from './series.service';

/**
 * The public statistics API, versioned apart from REST v1.
 */
@Module({ controllers: [SeriesController], providers: [SeriesService] })
export class StatsModule {}
