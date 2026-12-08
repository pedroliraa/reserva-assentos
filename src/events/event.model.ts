import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';

/**
 * Documento do evento (coleção `events`). Só o PATCH muda `version`; os
 * assentos ficam em `event_seats` para que reservas não mexam nela.
 * versionKey desligado para não confundir o `__v` do Mongoose com `version`.
 */
@Schema({ collection: 'events', versionKey: false })
export class EventDoc {
  _id: Types.ObjectId;

  @Prop({ required: true })
  name: string;

  @Prop({ required: true })
  startsAt: Date;

  @Prop({ required: true, min: 1 })
  version: number;
}

export const EventSchema = SchemaFactory.createForClass(EventDoc);
