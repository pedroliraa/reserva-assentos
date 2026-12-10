import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ObservableResult } from '@opentelemetry/api';
import { describeError } from '../common/describe-error';
import {
  RESERVATIONS_CREATED_QUEUE,
  RESERVATIONS_DLQ,
} from '../messaging/messaging.constants';
import { queueDepth } from '../telemetry/metrics';

const QUEUES = [RESERVATIONS_CREATED_QUEUE, RESERVATIONS_DLQ];
const TIMEOUT_MS = 2_000;

/**
 * Exporta a profundidade das filas como gauge. Lê a API de gestão do
 * RabbitMQ (porta 15672, mesmas credenciais da RABBITMQ_URL) em vez de um
 * checkQueue por AMQP: um checkQueue de fila inexistente fecharia o canal do
 * consumidor. Cada worker exporta o mesmo valor; o dashboard usa `max`.
 */
@Injectable()
export class QueueDepthGauge implements OnModuleInit {
  private readonly logger = new Logger(QueueDepthGauge.name);

  constructor(private readonly config: ConfigService) {}

  onModuleInit(): void {
    queueDepth.addCallback(async (result) => this.observe(result));
  }

  private async observe(result: ObservableResult): Promise<void> {
    const url = new URL(this.config.getOrThrow<string>('RABBITMQ_URL'));
    const auth = Buffer.from(
      `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`,
    ).toString('base64');
    const base = `http://${url.hostname}:${this.config.get<string>('RABBITMQ_MANAGEMENT_PORT') ?? '15672'}`;

    for (const queue of QUEUES) {
      try {
        const res = await fetch(`${base}/api/queues/%2F/${queue}`, {
          headers: { authorization: `Basic ${auth}` },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { messages?: number };
        if (typeof body.messages === 'number') {
          result.observe(body.messages, { queue });
        }
      } catch (error) {
        this.logger.warn(
          `Sem profundidade da fila ${queue}: ${describeError(error)}`,
        );
      }
    }
  }
}
