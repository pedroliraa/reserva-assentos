import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { describeError } from '../common/describe-error';
import {
  EventSeatsRepository,
  type HeldGroup,
} from '../events/event-seats.repository';
import { ReservationsPublisher } from '../messaging/reservations.publisher';
import { insertTombstoneIfMissing } from '../reservations/reservation-tombstone';
import { ReservationDoc } from '../reservations/reservation.model';
import { readNumber } from './read-number';
import { reservationsExpired } from '../telemetry/metrics';

/** Republicações confirmadas por reserva antes de ela expirar. */
export const MAX_REPUBLISH = 5;
/** Reservas tratadas por passo em cada rodada. */
const BATCH = 100;

/**
 * Varredura periódica, em todas as réplicas do worker, sem coordenação: cada
 * ação é um update condicional que confere o estado de novo, então duas
 * réplicas juntas só repetem trabalho que vira no-op.
 * 1. Republica reservas PENDING antigas (publicação perdida, mensagem na DLQ).
 * 2. Expira (CANCELLED + release) as que esgotaram as republicações.
 * 3. Resolve assentos HELD órfãos: reserva inexistente (grava tombstone),
 *    tombstone ou CANCELLED (release), CONFIRMED (sell).
 */
@Injectable()
export class Sweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(Sweeper.name);
  private readonly intervalMs: number;
  private readonly minAgeMs: number;
  private timer: NodeJS.Timeout | undefined;
  private stopping = false;

  constructor(
    config: ConfigService,
    @InjectModel(ReservationDoc.name)
    private readonly reservations: Model<ReservationDoc>,
    private readonly eventSeats: EventSeatsRepository,
    private readonly publisher: ReservationsPublisher,
  ) {
    this.intervalMs = readNumber(config, 'SWEEP_INTERVAL_SECONDS', 10) * 1000;
    this.minAgeMs = readNumber(config, 'SWEEP_MIN_AGE_SECONDS', 30) * 1000;
    if (this.intervalMs <= 0 || this.minAgeMs <= 0) {
      throw new Error(
        'SWEEP_INTERVAL_SECONDS e SWEEP_MIN_AGE_SECONDS devem ser > 0.',
      );
    }
  }

  onApplicationBootstrap(): void {
    this.schedule();
  }

  onModuleDestroy(): void {
    this.stopping = true;
    clearTimeout(this.timer);
  }

  /** Próxima rodada só depois que a atual termina: nunca se sobrepõem. */
  private schedule(): void {
    if (this.stopping) return;
    this.timer = setTimeout(() => {
      void this.sweep().finally(() => this.schedule());
    }, this.intervalMs);
  }

  async sweep(): Promise<void> {
    const now = new Date();
    const cutoff = new Date(now.getTime() - this.minAgeMs);
    await this.step('republicar', () => this.republishStale(now, cutoff));
    await this.step('expirar', () => this.expireExhausted(cutoff));
    await this.step('órfãos', () => this.resolveOrphans(cutoff));
  }

  /** Um passo que falha (ex.: Mongo fora) não impede os outros. */
  private async step(name: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logger.error(`Varredura (${name}) falhou: ${describeError(error)}`);
    }
  }

  /**
   * Reivindica uma reserva por vez com findOneAndUpdate: só a réplica que
   * casa o filtro republica, e no máximo uma vez a cada minAge. O contador
   * só sobe quando o broker confirma, então broker fora não gasta tentativas.
   */
  private async republishStale(now: Date, cutoff: Date): Promise<void> {
    let republished = 0;
    for (let i = 0; i < BATCH; i++) {
      const claimed = await this.reservations
        .findOneAndUpdate(
          {
            status: 'PENDING',
            createdAt: { $lt: cutoff },
            republishCount: { $not: { $gte: MAX_REPUBLISH } },
            $or: [
              { republishedAt: { $exists: false } },
              { republishedAt: { $lt: cutoff } },
            ],
          },
          { $set: { republishedAt: now } },
          // timestamps: false: republicar não muda o updatedAt do cliente.
          {
            sort: { createdAt: 1 },
            projection: { eventId: 1 },
            timestamps: false,
          },
        )
        .lean()
        .exec();
      if (!claimed) break;

      const id = claimed._id.toHexString();
      try {
        await this.publisher.publishReservationCreated({
          reservationId: id,
          eventId: claimed.eventId.toHexString(),
        });
      } catch (error) {
        this.logger.warn(
          `Reserva ${id}: republicação falhou, tenta na próxima rodada: ${describeError(error)}`,
        );
        break; // broker com problema: não adianta insistir nesta rodada
      }
      await this.reservations
        .updateOne(
          { _id: claimed._id },
          { $inc: { republishCount: 1 } },
          { timestamps: false },
        )
        .exec();
      republished++;
    }
    if (republished > 0) {
      this.logger.log(`${republished} reserva(s) PENDING republicada(s).`);
    }
  }

  /**
   * Reservas que esgotaram as republicações sem decisão: CANCELLED com filtro
   * em PENDING (se o worker decidir antes, não casa) e só então release.
   * Se cair entre os dois, o passo dos órfãos libera os assentos.
   */
  private async expireExhausted(cutoff: Date): Promise<void> {
    const exhausted = await this.reservations
      .find(
        {
          status: 'PENDING',
          republishCount: { $gte: MAX_REPUBLISH },
          republishedAt: { $lt: cutoff },
        },
        { eventId: 1, seatIds: 1 },
      )
      .limit(BATCH)
      .lean()
      .exec();

    for (const r of exhausted) {
      const { matchedCount } = await this.reservations
        .updateOne(
          { _id: r._id, status: 'PENDING' },
          { $set: { status: 'CANCELLED' } },
        )
        .exec();
      if (matchedCount === 0) continue;
      await this.eventSeats.release(
        r.eventId.toHexString(),
        r._id.toHexString(),
        r.seatIds,
      );
      reservationsExpired.add(1);
      this.logger.warn(
        `Reserva ${r._id.toHexString()} expirada após ${MAX_REPUBLISH} republicações; assentos liberados.`,
      );
    }
  }

  /**
   * Assentos HELD cuja reserva não está PENDING. A idade vem do ObjectId do
   * reservationId, gerado antes do hold: abaixo de minAge a reserva pode
   * estar sendo gravada agora, então fica para depois.
   */
  private async resolveOrphans(cutoff: Date): Promise<void> {
    for await (const group of this.eventSeats.findHeldGroups()) {
      if (!Types.ObjectId.isValid(group.reservationId)) continue;
      const id = new Types.ObjectId(group.reservationId);
      if (id.getTimestamp() >= cutoff) continue;
      await this.resolveOrphan(id, group);
    }
  }

  private async resolveOrphan(
    id: Types.ObjectId,
    group: HeldGroup,
  ): Promise<void> {
    const { eventId, reservationId, seatIds } = group;
    let reservation = await this.findStatus(id);
    if (!reservation) {
      // Grava o tombstone antes de liberar: um insert atrasado da API falha
      // por _id duplicado em vez de criar uma reserva sem assentos.
      await insertTombstoneIfMissing(
        this.reservations,
        id,
        new Types.ObjectId(eventId),
        seatIds,
      );
      reservation = await this.findStatus(id);
      if (!reservation) return;
    }

    let done = false;
    let action = '';
    if (reservation.aborted || reservation.status === 'CANCELLED') {
      done = await this.eventSeats.release(eventId, reservationId, seatIds);
      action = 'liberados';
    } else if (reservation.status === 'CONFIRMED') {
      done = await this.eventSeats.sell(eventId, reservationId, seatIds);
      action = 'vendidos';
    }
    if (done) {
      this.logger.warn(
        `Assentos ${seatIds.join(',')} órfãos da reserva ${reservationId} ` +
          `(${reservation.aborted ? 'tombstone' : reservation.status}) ${action}.`,
      );
    }
  }

  private findStatus(id: Types.ObjectId) {
    return this.reservations
      .findById(id, { status: 1, aborted: 1 })
      .lean()
      .exec();
  }
}
