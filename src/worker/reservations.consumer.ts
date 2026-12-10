import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import type { ConfirmChannel, ConsumeMessage } from 'amqplib';
import { Types } from 'mongoose';
import { describeError } from '../common/describe-error';
import { AmqpConnection } from '../messaging/amqp-connection';
import {
  ATTEMPT_HEADER,
  RESERVATIONS_CREATED_QUEUE,
  type ReservationCreatedMessage,
} from '../messaging/messaging.constants';
import { ReservationsPublisher } from '../messaging/reservations.publisher';
import { withConsumeSpan } from '../telemetry/amqp-tracing';
import { PaymentProcessor } from './payment.processor';

/** Mensagens sem ack por réplica do worker ao mesmo tempo. */
const PREFETCH = 5;
/** Na tentativa N com erro, a mensagem vai para a DLQ. */
const MAX_ATTEMPTS = 5;
/** Espera entre tentativas de (re)conectar ao broker. */
const RECONNECT_DELAY_MS = 2_000;
/** Quanto esperar as mensagens em processamento no desligamento (< stop_grace_period do compose). */
const DRAIN_TIMEOUT_MS = 20_000;

/**
 * Consome reservations.created com ack manual. O ack só vem depois que o
 * PaymentProcessor gravou tudo: se o processo cair antes, o broker reentrega
 * e as escritas condicionais completam o que faltou.
 */
@Injectable()
export class ReservationsConsumer
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(ReservationsConsumer.name);
  private stopping = false;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private channel: ConfirmChannel | undefined;
  private consumerTag: string | undefined;
  /** Mensagens em processamento: o desligamento espera por elas. */
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    private readonly amqp: AmqpConnection,
    private readonly publisher: ReservationsPublisher,
    private readonly processor: PaymentProcessor,
  ) {}

  onApplicationBootstrap(): void {
    void this.start();
  }

  /**
   * Desligamento gracioso (SIGTERM): para de receber mensagens novas, espera as
   * que já estão em processamento terminarem e darem ack, e só então a conexão
   * AMQP fecha (AmqpConnection fecha em onApplicationShutdown, depois deste hook).
   * Se estourar o prazo, o que faltou volta à fila e as escritas condicionais
   * do processador completam o trabalho na reentrega.
   */
  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.reconnectTimer);

    try {
      if (this.channel && this.consumerTag) {
        await this.channel.cancel(this.consumerTag);
      }
    } catch {
      // Canal já fechado: nada a cancelar.
    }

    if (this.inFlight.size === 0) return;
    this.logger.log(
      `Desligando: esperando ${this.inFlight.size} mensagem(ns) em processamento.`,
    );
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, DRAIN_TIMEOUT_MS);
    });
    await Promise.race([Promise.allSettled(this.inFlight), timeout]);
    clearTimeout(timer);
    if (this.inFlight.size > 0) {
      this.logger.warn(
        `Prazo esgotado com ${this.inFlight.size} mensagem(ns) sem ack; voltam à fila.`,
      );
    }
  }

  private async start(): Promise<void> {
    if (this.stopping) return;
    try {
      const channel = await this.amqp.channel();
      channel.once('close', () => this.scheduleRestart('canal fechado'));
      await channel.prefetch(PREFETCH);
      this.channel = channel;
      const { consumerTag } = await channel.consume(
        RESERVATIONS_CREATED_QUEUE,
        (msg) => this.track(this.handle(channel, msg)),
        { noAck: false },
      );
      this.consumerTag = consumerTag;
      this.logger.log(
        `Consumindo ${RESERVATIONS_CREATED_QUEUE} (prefetch ${PREFETCH}).`,
      );
    } catch (error) {
      this.scheduleRestart(describeError(error));
    }
  }

  private track(work: Promise<void>): void {
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work));
  }

  private scheduleRestart(reason: string): void {
    if (this.stopping || this.reconnectTimer) return;
    this.logger.warn(
      `Sem consumo (${reason}); nova tentativa em ${RECONNECT_DELAY_MS / 1000}s.`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.start();
    }, RECONNECT_DELAY_MS);
  }

  private async handle(
    channel: ConfirmChannel,
    msg: ConsumeMessage | null,
  ): Promise<void> {
    if (!msg) {
      // O broker cancelou o consumidor (ex.: fila apagada).
      this.scheduleRestart('consumidor cancelado pelo broker');
      return;
    }

    const message = parseMessage(msg.content);
    if (!message) {
      this.logger.error(
        `Mensagem inválida enviada à DLQ: ${msg.content.toString().slice(0, 200)}`,
      );
      settle(() => channel.nack(msg, false, false));
      return;
    }

    // O span cobre o processamento, o ack e a republicação; o trace continua
    // o da requisição que publicou a mensagem.
    await withConsumeSpan(
      RESERVATIONS_CREATED_QUEUE,
      msg.properties.headers,
      {
        'reservation.id': message.reservationId,
        'messaging.message.delivery_attempt': attemptOf(msg),
      },
      async () => {
        try {
          await this.processor.process(
            new Types.ObjectId(message.reservationId),
          );
          settle(() => channel.ack(msg));
        } catch (error) {
          await this.retryOrDeadLetter(channel, msg, message, error);
        }
      },
    );
  }

  /**
   * Republica com a tentativa seguinte (esperando a confirmação) e só então
   * dá ack na original; na última tentativa, nack sem requeue manda para a
   * DLQ pela dead-letter exchange.
   */
  private async retryOrDeadLetter(
    channel: ConfirmChannel,
    msg: ConsumeMessage,
    message: ReservationCreatedMessage,
    error: unknown,
  ): Promise<void> {
    const attempt = attemptOf(msg);
    const id = message.reservationId;

    if (attempt >= MAX_ATTEMPTS) {
      this.logger.error(
        `Reserva ${id}: falhou na tentativa ${attempt} de ${MAX_ATTEMPTS}; enviada à DLQ: ${describeError(error)}`,
      );
      settle(() => channel.nack(msg, false, false));
      return;
    }

    this.logger.warn(
      `Reserva ${id}: erro na tentativa ${attempt} de ${MAX_ATTEMPTS}; republicando: ${describeError(error)}`,
    );
    try {
      await this.publisher.publishReservationCreated(message, attempt + 1);
      settle(() => channel.ack(msg));
    } catch (publishError) {
      // Sem como republicar (broker com problema): devolve à fila. Se o canal
      // caiu, o broker já devolve sozinho.
      this.logger.error(
        `Reserva ${id}: republicação falhou; mensagem devolvida à fila: ${describeError(publishError)}`,
      );
      settle(() => channel.nack(msg, false, true));
    }
  }
}

/**
 * ack/nack num canal que já fechou lança erro; nesse caso o broker devolve a
 * mensagem à fila sozinho, então basta ignorar.
 */
function settle(action: () => void): void {
  try {
    action();
  } catch {
    // Canal fechado: a mensagem será reentregue.
  }
}

function attemptOf(msg: ConsumeMessage): number {
  const raw: unknown = msg.properties.headers?.[ATTEMPT_HEADER];
  const attempt = Number(raw);
  return Number.isInteger(attempt) && attempt >= 1 ? attempt : 1;
}

function parseMessage(content: Buffer): ReservationCreatedMessage | null {
  try {
    const parsed = JSON.parse(content.toString()) as Partial<
      Record<keyof ReservationCreatedMessage, unknown>
    >;
    const { reservationId, eventId } = parsed;
    if (
      typeof reservationId !== 'string' ||
      typeof eventId !== 'string' ||
      !/^[0-9a-f]{24}$/i.test(reservationId)
    ) {
      return null;
    }
    return { reservationId, eventId };
  } catch {
    return null;
  }
}
