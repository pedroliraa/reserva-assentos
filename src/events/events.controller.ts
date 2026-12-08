import { Body, Controller, Get, Param, Post, Res } from '@nestjs/common';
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

  /** 200 com o evento e o ETag da versão atual; 404 se não existir. */
  @Get(':eventId')
  async findOne(
    @Param('eventId') eventId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<EventResponse> {
    const event = await this.events.findById(eventId);
    res.setHeader('ETag', `"${event.version}"`);
    return event;
  }
}
