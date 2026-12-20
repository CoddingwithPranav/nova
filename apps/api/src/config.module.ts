import { Global, Module } from '@nestjs/common';
import { CONFIG, loadConfig, type AppConfig } from './config.js';

/**
 * Makes the validated environment injectable.
 *
 * `loadConfig` already runs at boot in `main.ts` to fail fast; this exposes the
 * same parsed result to services so none of them has to reach into
 * `process.env` and re-derive a default that has already been decided.
 */
@Global()
@Module({
  providers: [{ provide: CONFIG, useFactory: (): AppConfig => loadConfig() }],
  exports: [CONFIG],
})
export class AppConfigModule {}
