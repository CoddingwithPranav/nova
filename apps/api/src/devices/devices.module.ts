import { Module } from '@nestjs/common';
import { DevicesController } from './devices.controller.js';

/** Push-notification registrations (docs/mobile.md). */
@Module({ controllers: [DevicesController] })
export class DevicesModule {}
