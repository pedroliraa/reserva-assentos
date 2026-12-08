import { Body, Controller, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  createEventSchema,
  type CreateEvent,
  type EventResponse,
} from './events.schemas';
import { EventsService } from './events.service';

@Controller('events')
export class EventsController {
  constructor(private readonly events: EventsService) {}

  /** 201 com o evento e o ETag da versão, entre aspas (ex. "1"). */
  @Post()
  async create(
    @Body({ schema: createEventSchema }) body: CreateEvent,
    @Res({ passthrough: true }) res: Response,
  ): Promise<EventResponse> {
    const event = await this.events.create(body);
    res.setHeader('ETag', `"${event.version}"`);
    return event;
  }
}
