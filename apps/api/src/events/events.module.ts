import { Global, Module } from '@nestjs/common';
import { EventsService } from './events.service.js';

/**
 * Global because almost every module needs to announce something, and threading
 * the same single-subscriber service through each import list would add noise
 * without adding isolation — there is only ever one event stream.
 */
@Global()
@Module({
  providers: [EventsService],
  exports: [EventsService],
})
export class EventsModule {}
