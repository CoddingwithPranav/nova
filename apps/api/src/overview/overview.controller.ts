import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { OverviewService } from './overview.service.js';

@ApiTags('overview')
@Controller('overview')
export class OverviewController {
  constructor(private readonly overview: OverviewService) {}

  /** How much this lab has made — videos, workflows, runs, posts — and how much lately. */
  @Get('production')
  production() {
    return this.overview.production();
  }

  /** What the lab is holding and where — the Overview's storage panel. */
  @Get('storage')
  storage() {
    return this.overview.storage();
  }

  /** The Google Drive account behind the archive tier — quota and the lab's folder. */
  @Get('drive')
  drive() {
    return this.overview.drive();
  }
}
