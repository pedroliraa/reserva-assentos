import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AppException } from '../common/app.exception';
import { EventDoc } from './event.model';
import { EventSeatsDoc, SeatState } from './event-seats.model';
import { CreateEvent, EventResponse, SeatCounters } from './events.schemas';
import { seatIds } from './seat-ids';

@Injectable()
export class EventsService {
  constructor(
    @InjectModel(EventDoc.name) private readonly events: Model<EventDoc>,
    @InjectModel(EventSeatsDoc.name)
    private readonly eventSeats: Model<EventSeatsDoc>,
  ) {}

  /**
   * Cria o evento e todos os assentos AVAILABLE. Sem transação (Mongo sem
   * replica set), a ordem garante consistência: os assentos são gravados
   * primeiro, então nunca existe um evento visível sem assentos. Se o segundo
   * insert falhar, sobra só um mapa de assentos que ninguém referencia.
   */
  async create(input: CreateEvent): Promise<EventResponse> {
    const id = new Types.ObjectId();

    const ids = seatIds(input.rows, input.seatsPerRow);
    const seats: Record<string, SeatState> = {};
    for (const seatId of ids) {
      seats[seatId] = { status: 'AVAILABLE', reservationId: null };
    }
    const counters: SeatCounters = {
      total: ids.length,
      available: ids.length,
      held: 0,
      sold: 0,
    };

    await this.eventSeats.create({ _id: id, seats, counters });
    const event = await this.events.create({
      _id: id,
      name: input.name,
      startsAt: new Date(input.startsAt),
      version: 1,
    });

    return toEventResponse(event, counters);
  }

  /**
   * Evento com os contadores atuais. Id que não é um ObjectId válido é tratado
   * como inexistente: o contrato só define 404 para esta rota.
   */
  async findById(id: string): Promise<EventResponse> {
    if (!Types.ObjectId.isValid(id)) throw eventNotFound();

    const [event, seats] = await Promise.all([
      this.events.findById(id).lean().exec(),
      this.eventSeats.findById(id, { counters: 1 }).lean().exec(),
    ]);
    if (!event || !seats) throw eventNotFound();

    return toEventResponse(event, seats.counters);
  }
}

function eventNotFound(): AppException {
  return new AppException(
    HttpStatus.NOT_FOUND,
    'NOT_FOUND',
    'Evento não encontrado.',
  );
}

function toEventResponse(
  event: EventDoc,
  counters: SeatCounters,
): EventResponse {
  return {
    id: event._id.toHexString(),
    name: event.name,
    startsAt: event.startsAt.toISOString(),
    version: event.version,
    seats: counters,
  };
}
