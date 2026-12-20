import { Module } from '@nestjs/common';
import { CredentialsModule } from '../credentials/credentials.module.js';
import { OptionsController } from './options.controller.js';
import { SettingsModule } from '../settings/settings.module.js';

/**
 * Imports the credentials module because a dynamic option set — a provider's
 * live model list — is scoped to the account whose credential the operator
 * picked in the field above it.
 */
@Module({ imports: [CredentialsModule, SettingsModule], controllers: [OptionsController] })
export class OptionsModule {}
