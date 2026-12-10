import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { EventSeatsRepository } from '../events/event-seats.repository';
import { ReservationDoc } from '../reservations/reservation.model';
import { decisionDuration, reservationsDecided } from '../telemetry/metrics';
import { PaymentSimulator } from './payment-simulator';

/**
 * Decide o pagamento de uma reserva e acerta os assentos. Toda escrita é
 * condicional, então processar a mesma reserva duas vezes (reentrega, dois
 * workers) dá o mesmo resultado.
 */
@Injectable()
export class PaymentProcessor {
  private readonly logger = new Logger(PaymentProcessor.name);

  constructor(
    @InjectModel(ReservationDoc.name)
    private readonly reservations: Model<ReservationDoc>,
    private readonly eventSeats: EventSeatsRepository,
    private readonly payment: PaymentSimulator,
  ) {}

  async process(reservationId: Types.ObjectId): Promise<void> {
    const id = reservationId.toHexString();
    let reservation = await this.find(reservationId);
    if (!reservation) {
      this.logger.warn(`Reserva ${id} não existe; mensagem descartada.`);
      return;
    }

    if (reservation.status === 'PENDING') {
      const approved = await this.payment.charge();
      const status = approved ? 'CONFIRMED' : 'CANCELLED';
      // Só uma decisão vence: o filtro exige PENDING.
      const { matchedCount } = await this.reservations
        .updateOne(
          { _id: reservationId, status: 'PENDING' },
          { $set: { status } },
        )
        .exec();
      if (matchedCount === 1) {
        reservation.status = status; // objeto lean local, só para settleSeats
        // Só quem ganhou a transição conta: reentrega não conta duas vezes.
        reservationsDecided.add(1, { status });
        const createdAt = (reservation as { createdAt?: Date }).createdAt;
        if (createdAt) {
          decisionDuration.record((Date.now() - createdAt.getTime()) / 1000, {
            status,
          });
        }
        this.logger.log(`Reserva ${id}: ${status}.`);
      } else {
        reservation = await this.find(reservationId);
        if (!reservation) return;
        this.logger.log(
          `Reserva ${id} já decidida (${reservation.status}) por outra entrega.`,
        );
      }
    }

    await this.settleSeats(reservation);
  }

  /**
   * Leva os assentos ao estado que o status da reserva pede. Roda também
   * quando a reserva já estava decidida: se uma entrega anterior gravou o
   * status e caiu antes de mexer nos assentos, esta completa. Ambos os
   * updates exigem HELD por esta reserva, então repetir não muda nada.
   */
  private async settleSeats(reservation: ReservationDoc): Promise<void> {
    const eventId = reservation.eventId.toHexString();
    const id = reservation._id.toHexString();
    if (reservation.status === 'CONFIRMED') {
      await this.eventSeats.sell(eventId, id, reservation.seatIds);
    } else if (reservation.status === 'CANCELLED') {
      await this.eventSeats.release(eventId, id, reservation.seatIds);
    }
  }

  private find(id: Types.ObjectId) {
    return this.reservations.findById(id).lean().exec();
  }
}
