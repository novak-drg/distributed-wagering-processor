import { Controller, Get, Header, Inject } from '@nestjs/common';
import { Public } from '../../http/auth/public.decorator.ts';
import { PROMETHEUS_CONTENT_TYPE } from '../../platform/prometheus-text.ts';
import { MetricsScrape } from './metrics-scrape.ts';

/** Open like the health endpoints: label values are enumerations, never ids, amounts or player data. */
@Public()
@Controller('metrics')
export class MetricsController {
  constructor(@Inject(MetricsScrape) private readonly scrape: MetricsScrape) {}

  @Get()
  @Header('Content-Type', PROMETHEUS_CONTENT_TYPE)
  @Header('Cache-Control', 'no-store')
  metrics(): Promise<string> {
    return this.scrape.render();
  }
}
