import { Controller, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { AutomationService } from './automation.service.js';

/** The dashboard header's emergency stop. */
@ApiTags('automation')
@Controller('automation')
export class AutomationController {
  constructor(private readonly automation: AutomationService) {}

  @Post('stop')
  stop(@CurrentUser() user?: AuthenticatedUser) {
    return this.automation.stop(user?.email || user?.id || null);
  }

  @Post('resume')
  resume(@CurrentUser() user?: AuthenticatedUser) {
    return this.automation.resume(user?.email || user?.id || null);
  }
}
