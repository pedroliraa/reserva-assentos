import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { EventSeatsDoc, SeatState } from './event-seats.model';

/**
 * Operações no mapa de assentos de um evento, exportadas para outros módulos.
 * Cada método é uma operação atômica no documento do evento: os caminhos
 * `seats.<id>` vêm de ids já validados (^[A-Z][1-9][0-9]*$), sem `.` nem `$`.
 */
@Injectable()
export class EventSeatsRepository {
  constructor(
    @InjectModel(EventSeatsDoc.name)
    private readonly eventSeats: Model<EventSeatsDoc>,
  ) {}

  /**
   * Marca todos os assentos como HELD para a reserva, ou nenhum. Um único
   * updateOne: o filtro exige cada assento AVAILABLE, então assento ocupado ou
   * inexistente faz o filtro não casar e nada muda. true se reservou.
   */
  async hold(
    eventId: string,
    reservationId: string,
    seatIds: string[],
  ): Promise<boolean> {
    const filter: Record<string, unknown> = {
      _id: new Types.ObjectId(eventId),
    };
    const set: Record<string, SeatState> = {};
    for (const seatId of seatIds) {
      filter[`seats.${seatId}.status`] = 'AVAILABLE';
      set[`seats.${seatId}`] = { status: 'HELD', reservationId };
    }

    const { matchedCount } = await this.eventSeats
      .updateOne(filter, {
        $set: set,
        $inc: {
          'counters.available': -seatIds.length,
          'counters.held': seatIds.length,
        },
      })
      .exec();
    return matchedCount === 1;
  }

  /**
   * Estado atual dos assentos pedidos, só para escolher a mensagem de erro
   * depois de um hold que não casou. null se o evento não existe; assento
   * inexistente fica fora do resultado.
   */
  async findStates(
    eventId: string,
    seatIds: string[],
  ): Promise<Record<string, SeatState> | null> {
    const projection: Record<string, 1> = {};
    for (const seatId of seatIds) projection[`seats.${seatId}`] = 1;

    const doc = await this.eventSeats
      .findById(eventId, projection)
      .lean()
      .exec();
    return doc ? (doc.seats ?? {}) : null;
  }

  /**
   * Pagamento aprovado: HELD vira SOLD, mantendo o reservationId, e os
   * contadores mudam de uma vez. O filtro exige cada assento HELD por esta
   * reserva, então repetir a chamada não muda nada. true se vendeu.
   */
  async sell(
    eventId: string,
    reservationId: string,
    seatIds: string[],
  ): Promise<boolean> {
    const filter: Record<string, unknown> = {
      _id: new Types.ObjectId(eventId),
    };
    const set: Record<string, SeatState> = {};
    for (const seatId of seatIds) {
      filter[`seats.${seatId}.status`] = 'HELD';
      filter[`seats.${seatId}.reservationId`] = reservationId;
      set[`seats.${seatId}`] = { status: 'SOLD', reservationId };
    }

    const { matchedCount } = await this.eventSeats
      .updateOne(filter, {
        $set: set,
        $inc: {
          'counters.held': -seatIds.length,
          'counters.sold': seatIds.length,
        },
      })
      .exec();
    return matchedCount === 1;
  }

  /**
   * Desfaz um hold: volta os assentos para AVAILABLE e os contadores, de uma
   * vez. O filtro exige cada assento HELD por esta reserva, então nunca libera
   * assento de outra reserva e repetir a chamada não muda nada. true se liberou.
   */
  async release(
    eventId: string,
    reservationId: string,
    seatIds: string[],
  ): Promise<boolean> {
    const filter: Record<string, unknown> = {
      _id: new Types.ObjectId(eventId),
    };
    const set: Record<string, SeatState> = {};
    for (const seatId of seatIds) {
      filter[`seats.${seatId}.status`] = 'HELD';
      filter[`seats.${seatId}.reservationId`] = reservationId;
      set[`seats.${seatId}`] = { status: 'AVAILABLE', reservationId: null };
    }

    const { matchedCount } = await this.eventSeats
      .updateOne(filter, {
        $set: set,
        $inc: {
          'counters.available': seatIds.length,
          'counters.held': -seatIds.length,
        },
      })
      .exec();
    return matchedCount === 1;
  }
}
