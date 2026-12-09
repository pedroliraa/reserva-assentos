import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AppException } from '../common/app.exception';
import { EventDoc } from './event.model';
import { EventSeatsDoc, SeatState } from './event-seats.model';
import {
  CreateEvent,
  EventResponse,
  SeatCounters,
  SeatResponse,
  UpdateEvent,
} from './events.schemas';
import { compareSeatIds, seatIds } from './seat-ids';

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

  /**
   * Edição com concorrência otimista. A garantia vem de um único
   * findOneAndUpdate condicional na versão: entre edições simultâneas com a mesma versão,
   * exatamente uma casa o filtro e as outras recebem 412.
   */
  async update(
    id: string,
    expectedVersion: number,
    patch: UpdateEvent,
  ): Promise<EventResponse> {
    if (!Types.ObjectId.isValid(id)) throw eventNotFound();

    const set: Partial<Pick<EventDoc, 'name' | 'startsAt'>> = {};
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.startsAt !== undefined) set.startsAt = new Date(patch.startsAt);

    // Uma operação só: o filtro na versão, a gravação e a leitura do
    // resultado acontecem juntos no banco. A resposta é a desta edição, mesmo
    // que outra edição grave logo depois.
    const event = await this.events
      .findOneAndUpdate(
        { _id: id, version: expectedVersion },
        { $set: set, $inc: { version: 1 } },
        { returnDocument: 'after' },
      )
      .lean()
      .exec();

    if (!event) {
      // A leitura aqui só escolhe o erro (404 ou 412): nada é gravado depois.
      const current = await this.events
        .findById(id, { version: 1 })
        .lean()
        .exec();
      if (!current) throw eventNotFound();
      throw new AppException(
        HttpStatus.PRECONDITION_FAILED,
        'VERSION_MISMATCH',
        `Versão atual é ${current.version}`,
      );
    }

    // Os contadores ficam em event_seats e mudam com as reservas, não com o
    // PATCH: a resposta traz os atuais, como no GET.
    const seats = await this.eventSeats
      .findById(id, { counters: 1 })
      .lean()
      .exec();
    if (!seats) throw eventNotFound();

    return toEventResponse(event, seats.counters);
  }

  /**
   * Todos os assentos do evento, ordenados por fileira e número (A1, A2, …,
   * B1, …). Lê só o mapa de assentos; id inválido é 404, como no findById.
   */
  async findSeats(id: string): Promise<SeatResponse[]> {
    if (!Types.ObjectId.isValid(id)) throw eventNotFound();

    const doc = await this.eventSeats.findById(id, { seats: 1 }).lean().exec();
    if (!doc) throw eventNotFound();

    return Object.entries(doc.seats)
      .map(([seatId, seat]) => ({
        id: seatId,
        status: seat.status,
        reservationId: seat.reservationId,
      }))
      .sort((a, b) => compareSeatIds(a.id, b.id));
  }
}

export function eventNotFound(): AppException {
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
