import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  createEventSchema,
  type CreateEvent,
  type EventResponse,
  type SeatResponse,
  type UpdateEvent,
  updateEventSchema,
} from './events.schemas';
import { EventsService } from './events.service';
import { parseIfMatch } from './if-match';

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

  /** 200 com todos os assentos, em ordem; 404 se o evento não existir. */
  @Get(':eventId/seats')
  findSeats(@Param('eventId') eventId: string): Promise<SeatResponse[]> {
    return this.events.findSeats(eventId);
  }

  /**
   * 200 com o evento atualizado e o novo ETag. If-Match ausente: 428; fora do
   * formato: 400; versão velha: 412; evento inexistente: 404.
   */
  @Patch(':eventId')
  async update(
    @Param('eventId') eventId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body({ schema: updateEventSchema }) body: UpdateEvent,
    @Res({ passthrough: true }) res: Response,
  ): Promise<EventResponse> {
    const expectedVersion = parseIfMatch(ifMatch);
    const event = await this.events.update(eventId, expectedVersion, body);
    res.setHeader('ETag', `"${event.version}"`);
    return event;
  }
}
