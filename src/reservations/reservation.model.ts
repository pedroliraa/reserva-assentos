import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import type { ReservationStatus } from './reservations.schemas';

/**
 * Reserva (coleção `reservations`). Nasce PENDING; o worker de pagamento a
 * leva a CONFIRMED ou CANCELLED. createdAt e updatedAt vêm do `timestamps`.
 */
@Schema({ collection: 'reservations', versionKey: false, timestamps: true })
export class ReservationDoc {
  _id: Types.ObjectId;

  @Prop({ type: Types.ObjectId, required: true, index: true })
  eventId: Types.ObjectId;

  @Prop({ type: [String], required: true })
  seatIds: string[];

  @Prop({
    type: String,
    required: true,
    enum: ['PENDING', 'CONFIRMED', 'CANCELLED'],
  })
  status: ReservationStatus;

  /**
   * Interno, fora do contrato. true num tombstone: a reserva gravada como
   * CANCELLED porque o insert original falhou, e que nunca aconteceu. Separa
   * esse caso de uma reserva CANCELLED pelo worker. GET responde 404 para ele.
   */
  @Prop()
  aborted?: boolean;

  /**
   * Internos, fora do contrato, da varredura do worker: quando a reserva
   * PENDING foi republicada pela última vez e quantas republicações o broker
   * confirmou. Esgotado o limite, a varredura a expira (CANCELLED).
   */
  @Prop()
  republishedAt?: Date;

  @Prop()
  republishCount?: number;

  createdAt: Date;
  updatedAt: Date;
}

export const ReservationSchema = SchemaFactory.createForClass(ReservationDoc);

// Varredura: PENDING mais antigas que N segundos.
ReservationSchema.index({ status: 1, createdAt: 1 });
