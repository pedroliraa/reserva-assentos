import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'node:crypto';
import { Model, Types } from 'mongoose';
import { AppException } from '../common/app.exception';
import { EventSeatsRepository } from '../events/event-seats.repository';
import { eventNotFound } from '../events/events.service';
import { ReservationsPublisher } from '../messaging/reservations.publisher';
import {
  KEY_LOCK_MS,
  bodyHash,
  keyInProgress,
  keyReused,
} from './idempotency-key';
import {
  IdempotencyKeysRepository,
  type KeyLease,
} from './idempotency-keys.repository';
import { ReservationDoc } from './reservation.model';
import { ReservationResponse } from './reservations.schemas';

/**
 * O insert da reserva falhou e foi comprovado que ela não existe (tombstone
 * gravado, assentos liberados). Falha certa: a chave pode ser apagada.
 * Responde 500 como qualquer erro inesperado.
 */
class ReservationAborted extends Error {
  constructor(cause: unknown) {
    super(
      `Reserva não gravada: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

type Acquired =
  { replay: ReservationResponse } | { lease: KeyLease; takenOver: boolean };

@Injectable()
export class ReservationsService {
  private readonly logger = new Logger(ReservationsService.name);

  constructor(
    @InjectModel(ReservationDoc.name)
    private readonly reservations: Model<ReservationDoc>,
    private readonly eventSeats: EventSeatsRepository,
    private readonly keys: IdempotencyKeysRepository,
    private readonly publisher: ReservationsPublisher,
  ) {}

  /**
   * Reserva (ou reenvio idempotente) e, se ela ainda estiver PENDING, publica
   * na fila do pagamento. Também republica no reenvio: se a réplica que gravou
   * caiu antes de publicar, o reenvio do cliente repõe a mensagem.
   */
  async create(
    eventId: string,
    key: string,
    seatIds: string[],
  ): Promise<ReservationResponse> {
    const reservation = await this.reserveOnce(eventId, key, seatIds);
    await this.announce(reservation);
    return reservation;
  }

  /**
   * Falha ao publicar não desfaz nada: a reserva já existe e a varredura de
   * PENDING antigas repõe a mensagem. Duplicatas são inofensivas, porque o
   * worker faz transições condicionais.
   */
  private async announce(reservation: ReservationResponse): Promise<void> {
    if (reservation.status !== 'PENDING') return;
    try {
      await this.publisher.publishReservationCreated({
        reservationId: reservation.id,
        eventId: reservation.eventId,
      });
    } catch (error) {
      this.logger.error(
        `Reserva ${reservation.id} gravada mas não publicada; a varredura repõe: ${describe(error)}`,
      );
    }
  }

  /**
   * Reserva tudo-ou-nada e idempotente por (evento, Idempotency-Key).
   * 1. A tentativa vira dona da chave (ou devolve o resultado de outra).
   * 2. Reserva: hold condicional, insert, proteção com upsert.
   * 3. Marca a chave DONE; em falha certa apaga a chave, em falha incerta a
   *    deixa vencer para a próxima tentativa resolver.
   */
  private async reserveOnce(
    eventId: string,
    key: string,
    seatIds: string[],
  ): Promise<ReservationResponse> {
    if (!Types.ObjectId.isValid(eventId)) throw eventNotFound();

    const acquired = await this.acquireKey(
      new Types.ObjectId(eventId),
      key,
      bodyHash(seatIds),
    );
    if ('replay' in acquired) return acquired.replay;
    const { lease, takenOver } = acquired;

    try {
      if (takenOver) {
        // A dona anterior não terminou: resolve a reserva dela antes de tudo.
        const previous = await this.settle(
          eventId,
          lease.reservationId,
          seatIds,
        );
        if (previous) {
          await this.finish(lease);
          return toReservationResponse(previous);
        }
        lease.reservationId = new Types.ObjectId();
        if (!(await this.keys.setReservation(lease, lease.reservationId))) {
          throw keyInProgress(); // outra tentativa assumiu a chave
        }
      }

      const reservation = await this.reserve(
        eventId,
        lease.reservationId,
        seatIds,
      );
      await this.finish(lease);
      return toReservationResponse(reservation);
    } catch (error) {
      if (isCertainFailure(error)) {
        await this.keys.delete(lease).catch((deleteError: unknown) => {
          this.logger.error(
            `Chave de idempotência ${lease.id.toHexString()} não apagada; vence em ${KEY_LOCK_MS / 1000}s.`,
            deleteError instanceof Error ? deleteError.stack : deleteError,
          );
        });
      }
      throw error;
    }
  }

  async findById(id: string): Promise<ReservationResponse> {
    if (!Types.ObjectId.isValid(id)) throw reservationNotFound();

    const reservation = await this.findReal(new Types.ObjectId(id));
    if (!reservation) throw reservationNotFound();

    return toReservationResponse(reservation);
  }

  /**
   * Passo 1. O índice único em (eventId, key) escolhe a dona. Quem perde lê o
   * registro só para escolher a resposta; a única escrita depois da leitura
   * (assumir chave vencida) é um updateOne condicional.
   */
  private async acquireKey(
    eventId: Types.ObjectId,
    key: string,
    hash: string,
  ): Promise<Acquired> {
    // Repete só se a chave sumir entre o insert recusado e a leitura (a dona
    // anterior a apagou após uma falha certa).
    for (let attempt = 0; attempt < 3; attempt++) {
      const owner = randomUUID();
      const now = new Date();
      const lockedUntil = new Date(now.getTime() + KEY_LOCK_MS);
      const reservationId = new Types.ObjectId();

      const id = await this.keys.insert({
        eventId,
        key,
        bodyHash: hash,
        reservationId,
        owner,
        lockedUntil,
      });
      if (id) return { lease: { id, owner, reservationId }, takenOver: false };

      const existing = await this.keys.find(eventId, key);
      if (!existing) continue;
      if (existing.bodyHash !== hash) throw keyReused();
      if (existing.status === 'DONE') {
        return { replay: await this.replay(existing.reservationId) };
      }
      if (existing.lockedUntil && existing.lockedUntil > now) {
        throw keyInProgress();
      }

      const took = await this.keys.takeOver(
        existing._id,
        existing.owner,
        owner,
        now,
        lockedUntil,
      );
      if (!took) throw keyInProgress(); // outra tentativa assumiu antes
      this.logger.warn(
        `Chave de idempotência ${existing._id.toHexString()} vencida assumida.`,
      );
      return {
        lease: {
          id: existing._id,
          owner,
          reservationId: existing.reservationId,
        },
        takenOver: true,
      };
    }
    throw keyInProgress();
  }

  /** Reserva já concluída com esta chave: a mesma reserva, status atual. */
  private async replay(
    reservationId: Types.ObjectId,
  ): Promise<ReservationResponse> {
    const reservation = await this.findReal(reservationId);
    if (!reservation) {
      throw new Error(
        `Chave DONE aponta para a reserva ${reservationId.toHexString()}, que não existe.`,
      );
    }
    return toReservationResponse(reservation);
  }

  /** Marca a chave DONE. Se a tentativa perdeu a chave, a nova dona resolve
   * o mesmo reservationId e chega a esta mesma reserva. */
  private async finish(lease: KeyLease): Promise<void> {
    if (!(await this.keys.markDone(lease))) {
      this.logger.warn(
        `Chave ${lease.id.toHexString()} assumida por outra tentativa antes do DONE; ` +
          `ela vai resolver a reserva ${lease.reservationId.toHexString()}.`,
      );
    }
  }

  /**
   * Passo 2. O id da reserva já existe (veio da chave), então os assentos
   * ficam HELD com ele no mesmo updateOne condicional. Só depois a reserva
   * PENDING é gravada.
   */
  private async reserve(
    eventId: string,
    id: Types.ObjectId,
    seatIds: string[],
  ): Promise<ReservationDoc> {
    const held = await this.eventSeats.hold(eventId, id.toHexString(), seatIds);
    if (!held) throw await this.holdFailure(eventId, seatIds);

    try {
      return await this.reservations.create({
        _id: id,
        eventId: new Types.ObjectId(eventId),
        seatIds,
        status: 'PENDING',
      });
    } catch (error) {
      let existing: ReservationDoc | null;
      try {
        existing = await this.settle(eventId, id, seatIds);
      } catch (settleError) {
        this.logger.error(
          `Reserva ${id.toHexString()}: insert falhou e não foi possível resolver; ` +
            `assentos ${seatIds.join(',')} continuam HELD.`,
          settleError instanceof Error ? settleError.stack : settleError,
        );
        throw error; // falha incerta: a chave fica e vence
      }
      if (existing) {
        this.logger.warn(
          `Reserva ${id.toHexString()}: o insert deu erro mas tinha gravado; assentos mantidos.`,
        );
        return existing;
      }
      throw new ReservationAborted(error);
    }
  }

  /**
   * Decide o destino de uma reserva cujo insert pode ou não ter acontecido,
   * sem ler-decidir-gravar: um upsert com $setOnInsert grava um tombstone
   * (CANCELLED, aborted) só se ela não existir, e o _id único decide.
   * - Tombstone gravado, ou já existente: a reserva nunca aconteceu (e um
   *   insert atrasado falha por _id duplicado). Libera os assentos presos por
   *   ela e devolve null.
   * - Reserva real existente: devolve-a; nada é liberado.
   * Erros do banco (upsert ou release) propagam: o resultado fica incerto.
   */
  private async settle(
    eventId: string,
    id: Types.ObjectId,
    seatIds: string[],
  ): Promise<ReservationDoc | null> {
    const now = new Date();
    const { upsertedCount } = await this.reservations
      .updateOne(
        { _id: id },
        {
          $setOnInsert: {
            eventId: new Types.ObjectId(eventId),
            seatIds,
            status: 'CANCELLED',
            aborted: true,
            createdAt: now,
            updatedAt: now,
          },
        },
        // timestamps: false porque o Mongoose acrescentaria
        // $set: { updatedAt } e alteraria a reserva quando ela já existe.
        { upsert: true, timestamps: false },
      )
      .exec();

    if (upsertedCount === 0) {
      const existing = await this.reservations.findById(id).lean().exec();
      if (existing && !existing.aborted) return existing;
    }

    // Condicional ao reservationId: repetir não muda nada.
    const released = await this.eventSeats.release(
      eventId,
      id.toHexString(),
      seatIds,
    );
    this.logger.warn(
      `Reserva ${id.toHexString()} não aconteceu; assentos ${seatIds.join(',')} ` +
        (released ? 'liberados.' : 'já não estavam presos por ela.'),
    );
    return null;
  }

  /** Reserva visível ao cliente: tombstones não contam. */
  private findReal(id: Types.ObjectId) {
    return this.reservations
      .findOne({ _id: id, aborted: { $ne: true } })
      .lean()
      .exec();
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

/**
 * Falhas em que se sabe que nenhuma reserva ficou para trás: a chave pode ser
 * apagada para o cliente tentar de novo. Qualquer outro erro é incerto.
 */
function isCertainFailure(error: unknown): boolean {
  if (error instanceof ReservationAborted) return true;
  return (
    error instanceof AppException &&
    (error.code === 'SEAT_UNAVAILABLE' || error.code === 'NOT_FOUND')
  );
}

/** Mensagem legível; AggregateError (ex.: ECONNREFUSED em IPv4 e IPv6) vem
 * com message vazia, então junta as mensagens internas. */
function describe(error: unknown): string {
  // Checa a forma, não a classe: erros de outro realm (vm do Jest) falham no
  // instanceof.
  if (typeof error !== 'object' || error === null) return String(error);
  const { message, name, errors } = error as {
    message?: string;
    name?: string;
    errors?: unknown;
  };
  if (Array.isArray(errors) && errors.length > 0) {
    return errors.map(describe).join('; ');
  }
  return message || name || 'erro sem mensagem';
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
