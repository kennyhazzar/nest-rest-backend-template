import { Inject, Injectable } from '@nestjs/common';
import { HealthIndicatorResult, HealthIndicatorService } from '@nestjs/terminus';

import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';

@Injectable()
export class DrizzleHealthIndicator {
  constructor(
    @Inject(DRIZZLE_CONNECTION)
    private readonly db: { probeDatabase(): Promise<boolean> },
    private readonly indicator: HealthIndicatorService,
  ) {}

  async pingCheck(key: string): Promise<HealthIndicatorResult> {
    const check = this.indicator.check(key);
    try {
      return (await this.db.probeDatabase()) ? check.up() : check.down();
    } catch {
      return check.down();
    }
  }
}
