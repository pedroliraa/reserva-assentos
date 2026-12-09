import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';

export type IdempotencyStatus = 'IN_PROGRESS' | 'DONE';

/**
 * Uma Idempotency-Key por evento (coleção `idempotency_keys`). O índice único
 * em (eventId, key) faz o próprio Mongo escolher, entre requisições
 * simultâneas com a mesma chave, uma única dona.
 */
@Schema({ collection: 'idempotency_keys', versionKey: false, timestamps: true })
export class IdempotencyKeyDoc {
  _id: Types.ObjectId;

  @Prop({ type: Types.ObjectId, required: true })
  eventId: Types.ObjectId;

  @Prop({ required: true })
  key: string;

  /** sha256 dos seatIds ordenados: mesmo corpo, mesmo hash. */
  @Prop({ required: true })
  bodyHash: string;

  @Prop({ type: String, required: true, enum: ['IN_PROGRESS', 'DONE'] })
  status: IdempotencyStatus;

  /** Reserva da tentativa atual; gerado antes do hold. */
  @Prop({ type: Types.ObjectId, required: true })
  reservationId: Types.ObjectId;

  /** Token da tentativa dona; toda escrita da tentativa é condicional a ele. */
  @Prop({ required: true })
  owner: string;

  /** Até quando a dona tem a chave; depois disso outra tentativa pode assumir. */
  @Prop({ type: Date })
  lockedUntil?: Date;
}

export const IdempotencyKeySchema =
  SchemaFactory.createForClass(IdempotencyKeyDoc);
IdempotencyKeySchema.index({ eventId: 1, key: 1 }, { unique: true });
