import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import type { SeatCounters } from './events.schemas';

export type SeatStatus = 'AVAILABLE' | 'HELD' | 'SOLD';

export interface SeatState {
  status: SeatStatus;
  reservationId: string | null;
}

/**
 * Mapa de assentos de um evento (coleção `event_seats`), com o mesmo _id do
 * evento. Um documento só por evento: um único updateOne condicional muda
 * vários assentos e os contadores de uma vez (DECISOES.md, decisão 2).
 */
@Schema({ collection: 'event_seats', versionKey: false })
export class EventSeatsDoc {
  _id: Types.ObjectId;

  @Prop({ type: Object, required: true })
  seats: Record<string, SeatState>;

  @Prop({ type: Object, required: true })
  counters: SeatCounters;
}

export const EventSeatsSchema = SchemaFactory.createForClass(EventSeatsDoc);
