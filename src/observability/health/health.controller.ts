import { Controller, Get } from '@nestjs/common';
import { Public } from '../../http/auth/public.decorator.ts';
import { ReadinessUnavailableException } from '../../http/http-errors.ts';
import { HealthService, type ReadinessReport } from './health.service.ts';

// Health stays open whatever authentication is in place.
@Public()
@Controller('health')
export class HealthController {
  constructor(private readonly health: HealthService) {}

  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready(): Promise<ReadinessReport> {
    const report = await this.health.readiness();
    if (report.status !== 'ok') {
      // The exception filter sends this report as the 503 body, unchanged.
      throw new ReadinessUnavailableException(report);
    }
    return report;
  }
}
