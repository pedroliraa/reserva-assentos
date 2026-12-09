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

  createdAt: Date;
  updatedAt: Date;
}

export const ReservationSchema = SchemaFactory.createForClass(ReservationDoc);
