import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AppException } from '../common/app.exception';
import { EventSeatsRepository } from '../events/event-seats.repository';
import { eventNotFound } from '../events/events.service';
import { ReservationDoc } from './reservation.model';
import { ReservationResponse } from './reservations.schemas';

@Injectable()
export class ReservationsService {
  private readonly logger = new Logger(ReservationsService.name);

  constructor(
    @InjectModel(ReservationDoc.name)
    private readonly reservations: Model<ReservationDoc>,
    private readonly eventSeats: EventSeatsRepository,
  ) {}

  /**
   * Reserva tudo-ou-nada. O id da reserva é gerado antes, para os assentos
   * já ficarem HELD com ele no mesmo updateOne condicional. Só depois a
   * reserva PENDING é gravada.
   */
  async create(
    eventId: string,
    seatIds: string[],
  ): Promise<ReservationResponse> {
    if (!Types.ObjectId.isValid(eventId)) throw eventNotFound();

    const id = new Types.ObjectId();
    const held = await this.eventSeats.hold(eventId, id.toHexString(), seatIds);
    if (!held) throw await this.holdFailure(eventId, seatIds);

    let reservation: ReservationDoc;
    try {
      reservation = await this.reservations.create({
        _id: id,
        eventId: new Types.ObjectId(eventId),
        seatIds,
        status: 'PENDING',
      });
    } catch (error) {
      const existing = await this.settleFailedInsert(eventId, id, seatIds);
      if (existing) return toReservationResponse(existing);
      throw error;
    }

    return toReservationResponse(reservation);
  }

  /**
   * O insert da reserva deu erro, mas um erro (ex. timeout de rede) não prova
   * que o Mongo não gravou. Liberar os assentos de uma reserva que existe
   * permitiria vender o mesmo assento duas vezes. Então, antes de liberar:
   *
   * Um upsert com $setOnInsert grava a reserva como CANCELLED só se ela não
   * existir. O _id único decide de forma atômica:
   * - upsertedCount 1: o insert original não aconteceu, e agora nunca vai
   *   acontecer (um insert atrasado falha por _id duplicado). Libera os
   *   assentos (camada 1) e devolve null: o chamador relança o erro (500).
   * - upsertedCount 0: a reserva existe, o insert tinha gravado. Nada é
   *   liberado; ela é devolvida e a requisição responde 201 normalmente.
   * Se o próprio upsert falhar, nada é liberado: na dúvida, os assentos ficam
   * HELD e a varredura da Fase 2 resolve (PLANO.md).
   */
  private async settleFailedInsert(
    eventId: string,
    id: Types.ObjectId,
    seatIds: string[],
  ): Promise<ReservationDoc | null> {
    const reservationId = id.toHexString();
    const now = new Date();
    let upserted: boolean;
    try {
      const result = await this.reservations
        .updateOne(
          { _id: id },
          {
            $setOnInsert: {
              eventId: new Types.ObjectId(eventId),
              seatIds,
              status: 'CANCELLED',
              createdAt: now,
              updatedAt: now,
            },
          },
          // timestamps: false porque o Mongoose acrescentaria
          // $set: { updatedAt } e alteraria a reserva quando ela já existe.
          { upsert: true, timestamps: false },
        )
        .exec();
      upserted = result.upsertedCount === 1;
    } catch (upsertError) {
      this.logger.error(
        `Reserva ${reservationId}: insert e upsert de cancelamento falharam; ` +
          `assentos ${seatIds.join(',')} continuam HELD.`,
        upsertError instanceof Error ? upsertError.stack : upsertError,
      );
      return null;
    }

    if (!upserted) {
      this.logger.warn(
        `Reserva ${reservationId}: o insert deu erro mas tinha gravado; ` +
          'assentos mantidos.',
      );
      return this.reservations.findById(id).lean().exec();
    }

    await this.releaseHold(eventId, reservationId, seatIds);
    return null;
  }

  /**
   * Camada 1 da compensação: a reserva com certeza não existe (foi gravada
   * como CANCELLED pelo upsert), então os assentos presos com o id dela voltam
   * a AVAILABLE. Se a liberação falhar, a varredura da Fase 2 resolve.
   */
  private async releaseHold(
    eventId: string,
    reservationId: string,
    seatIds: string[],
  ): Promise<void> {
    try {
      const released = await this.eventSeats.release(
        eventId,
        reservationId,
        seatIds,
      );
      this.logger.warn(
        `Reserva ${reservationId} cancelada (insert falhou); assentos ${seatIds.join(',')} ` +
          (released ? 'liberados.' : 'já não estavam presos por ela.'),
      );
    } catch (releaseError) {
      this.logger.error(
        `Reserva ${reservationId} cancelada, mas assentos ${seatIds.join(',')} ` +
          'continuam HELD: a liberação também falhou.',
        releaseError instanceof Error ? releaseError.stack : releaseError,
      );
    }
  }

  async findById(id: string): Promise<ReservationResponse> {
    if (!Types.ObjectId.isValid(id)) throw reservationNotFound();

    const reservation = await this.reservations.findById(id).lean().exec();
    if (!reservation) throw reservationNotFound();

    return toReservationResponse(reservation);
  }

  /**
   * Escolhe o erro de um hold que não casou. A leitura só monta a resposta
   * (404 ou 409): nada é gravado depois dela.
   */
  private async holdFailure(
    eventId: string,
    seatIds: string[],
  ): Promise<AppException> {
    const states = await this.eventSeats.findStates(eventId, seatIds);
    if (!states) return eventNotFound();

    const taken = seatIds.find((s) => states[s]?.status !== 'AVAILABLE');
    return new AppException(
      HttpStatus.CONFLICT,
      'SEAT_UNAVAILABLE',
      taken ? `Assento ${taken} indisponível` : 'Assentos indisponíveis',
    );
  }
}

function reservationNotFound(): AppException {
  return new AppException(
    HttpStatus.NOT_FOUND,
    'NOT_FOUND',
    'Reserva não encontrada.',
  );
}

function toReservationResponse(r: ReservationDoc): ReservationResponse {
  return {
    id: r._id.toHexString(),
    eventId: r.eventId.toHexString(),
    seatIds: r.seatIds,
    status: r.status,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}
