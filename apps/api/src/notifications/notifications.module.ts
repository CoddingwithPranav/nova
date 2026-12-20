import { Module } from '@nestjs/common';
import { NotificationsController } from './notifications.controller.js';

/** The operator's notifications — published videos, with their links. */
@Module({ controllers: [NotificationsController] })
export class NotificationsModule {}
