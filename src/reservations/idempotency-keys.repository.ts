import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, mongo } from 'mongoose';
import { IdempotencyKeyDoc } from './idempotency-key.model';

/** Uma tentativa dona da chave. */
export interface KeyLease {
  id: Types.ObjectId;
  owner: string;
  reservationId: Types.ObjectId;
}

/**
 * Operações na coleção idempotency_keys. Cada uma é uma operação atômica; as
 * escritas de uma tentativa são condicionais ao seu `owner`, então uma
 * tentativa que perdeu a chave não altera nada.
 */
@Injectable()
export class IdempotencyKeysRepository {
  constructor(
    @InjectModel(IdempotencyKeyDoc.name)
    private readonly keys: Model<IdempotencyKeyDoc>,
  ) {}

  /**
   * Passo 1: grava a chave IN_PROGRESS. Devolve false se a chave já existe
   * (o índice único recusou o insert): quem chegou primeiro é a dona.
   */
  async insert(doc: {
    eventId: Types.ObjectId;
    key: string;
    bodyHash: string;
    reservationId: Types.ObjectId;
    owner: string;
    lockedUntil: Date;
  }): Promise<Types.ObjectId | null> {
    try {
      const created = await this.keys.create({ ...doc, status: 'IN_PROGRESS' });
      return created._id;
    } catch (error) {
      if (error instanceof mongo.MongoServerError && error.code === 11000) {
        return null;
      }
      throw error;
    }
  }

  find(eventId: Types.ObjectId, key: string) {
    return this.keys.findOne({ eventId, key }).lean().exec();
  }

  /**
   * Assume uma chave IN_PROGRESS cujo prazo venceu, com um único updateOne: o
   * filtro exige a mesma dona lida e o prazo vencido, então entre várias
   * tentativas só uma assume. O reservationId é mantido para a nova dona
   * resolver a reserva que a anterior pode ter deixado pela metade.
   */
  async takeOver(
    id: Types.ObjectId,
    previousOwner: string,
    owner: string,
    now: Date,
    lockedUntil: Date,
  ): Promise<boolean> {
    const { matchedCount } = await this.keys
      .updateOne(
        {
          _id: id,
          owner: previousOwner,
          status: 'IN_PROGRESS',
          lockedUntil: { $lte: now },
        },
        { $set: { owner, lockedUntil } },
      )
      .exec();
    return matchedCount === 1;
  }

  /** Troca a reserva da tentativa (depois de resolver a anterior). */
  async setReservation(
    lease: KeyLease,
    reservationId: Types.ObjectId,
  ): Promise<boolean> {
    const { matchedCount } = await this.keys
      .updateOne(
        { _id: lease.id, owner: lease.owner, status: 'IN_PROGRESS' },
        { $set: { reservationId } },
      )
      .exec();
    return matchedCount === 1;
  }

  /** Passo final: DONE com a reserva. false se a tentativa perdeu a chave. */
  async markDone(lease: KeyLease): Promise<boolean> {
    const { matchedCount } = await this.keys
      .updateOne(
        { _id: lease.id, owner: lease.owner, status: 'IN_PROGRESS' },
        {
          $set: { status: 'DONE', reservationId: lease.reservationId },
          $unset: { lockedUntil: 1 },
        },
      )
      .exec();
    return matchedCount === 1;
  }

  /** Apaga a chave após uma falha certa, para permitir nova tentativa. */
  async delete(lease: KeyLease): Promise<void> {
    await this.keys
      .deleteOne({ _id: lease.id, owner: lease.owner, status: 'IN_PROGRESS' })
      .exec();
  }
}
