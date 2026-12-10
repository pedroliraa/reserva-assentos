import { Body, Controller, Get, Headers, Param, Post } from '@nestjs/common';
import { requireIdempotencyKey } from './idempotency-key';
import {
  createReservationSchema,
  type CreateReservation,
  type ReservationResponse,
} from './reservations.schemas';
import { ReservationsService } from './reservations.service';

/** Sem prefixo: as rotas seguem os caminhos do contrato. */
@Controller()
export class ReservationsController {
  constructor(private readonly reservations: ReservationsService) {}

  /** 201 com a reserva PENDING; 409 se algum assento não está AVAILABLE. */
  @Post('events/:eventId/reservations')
  create(
    @Param('eventId') eventId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body({ schema: createReservationSchema }) body: CreateReservation,
  ): Promise<ReservationResponse> {
    const key = requireIdempotencyKey(idempotencyKey);
    return this.reservations.create(eventId, key, body.seatIds);
  }

  /** 200 com a reserva e o status atual; 404 se não existir. */
  @Get('reservations/:reservationId')
  findOne(
    @Param('reservationId') reservationId: string,
  ): Promise<ReservationResponse> {
    return this.reservations.findById(reservationId);
  }
}
