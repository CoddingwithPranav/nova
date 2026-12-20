import { Controller, Get, Inject } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { isDemoMode } from '@homelab/shared';
import { CONFIG, type AppConfig } from '../config.js';
import { Public } from './public.decorator.js';

/**
 * What the sign-in page needs to know before anyone is signed in.
 *
 * Public by necessity — it is read by someone who has no session yet — and
 * deliberately tiny. It says whether an account can be created, and nothing
 * else: no version, no hostname, no counts. An unauthenticated endpoint is a
 * disclosure surface, and this one discloses a boolean the sign-up route
 * already reveals by refusing.
 *
 * Without it the sign-in page offers "Set up the first account" on a lab where
 * sign-up is closed, and the operator meets "Email and password sign up is not
 * enabled" with no way to tell whether the lab is misconfigured or they simply
 * clicked the wrong link.
 */
@ApiTags('auth')
@Controller('auth-config')
export class AuthConfigController {
  constructor(@Inject(CONFIG) private readonly config: AppConfig) {}

  @Public()
  @Get()
  read() {
    // A public demo publishes its shared account here so the sign-in page can
    // offer it. Those credentials are public on purpose; the operator's are not.
    if (isDemoMode()) {
      const email = process.env.DEMO_EMAIL?.trim();
      const password = process.env.DEMO_PASSWORD?.trim();
      return { signupEnabled: false, demo: email && password ? { email, password } : null };
    }
    return { signupEnabled: this.config.SIGNUP_ENABLED };
  }
}
