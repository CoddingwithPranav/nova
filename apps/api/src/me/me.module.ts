import { Module } from '@nestjs/common';
import { MeController } from './me.controller.js';

/** The signed-in person's own preferences. */
@Module({ controllers: [MeController] })
export class MeModule {}
