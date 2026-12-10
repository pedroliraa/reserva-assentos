import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { connect, type ChannelModel, type ConfirmChannel } from 'amqplib';
import {
  RESERVATIONS_CREATED_QUEUE,
  RESERVATIONS_DLQ,
  RESERVATIONS_DLX,
} from './messaging.constants';

/** Tempo máximo para abrir o socket com o broker. */
const CONNECT_TIMEOUT_MS = 2_000;

interface Opened {
  connection: ChannelModel;
  channel: ConfirmChannel;
}

/**
 * Conexão AMQP com um canal de confirmação. Abre na primeira chamada (a API
 * sobe mesmo com o RabbitMQ fora) e, se a conexão ou o canal fecharem,
 * esquece-os: a chamada seguinte reconecta. É o único estado em memória.
 */
@Injectable()
export class AmqpConnection implements OnApplicationShutdown {
  private readonly logger = new Logger(AmqpConnection.name);
  private opening: Promise<Opened> | null = null;

  constructor(private readonly config: ConfigService) {}

  async channel(): Promise<ConfirmChannel> {
    if (!this.opening) {
      // Só esquece se ainda for esta tentativa: o close atrasado de uma
      // conexão antiga não apaga a nova.
      const forget = () => {
        if (this.opening === attempt) this.opening = null;
      };
      const attempt: Promise<Opened> = this.open(forget).catch(
        (error: unknown) => {
          forget();
          throw error;
        },
      );
      this.opening = attempt;
    }
    return (await this.opening).channel;
  }

  /** Fecha por último: o consumidor do worker já esperou o que estava em processamento. */
  async onApplicationShutdown(): Promise<void> {
    const opening = this.opening;
    this.opening = null;
    if (!opening) return;
    try {
      await (await opening).connection.close();
    } catch {
      // Já fechada ou nunca aberta: nada a fazer.
    }
  }

  private async open(forget: () => void): Promise<Opened> {
    const url = this.config.getOrThrow<string>('RABBITMQ_URL');
    const connection = await connect(url, { timeout: CONNECT_TIMEOUT_MS });
    connection.on('error', (error: Error) =>
      this.logger.error(`Conexão AMQP com erro: ${error.message}`),
    );
    connection.on('close', forget);

    try {
      const channel = await connection.createConfirmChannel();
      channel.on('error', (error: Error) =>
        this.logger.error(`Canal AMQP com erro: ${error.message}`),
      );
      // Canal fechado com a conexão aberta (ex.: PRECONDITION_FAILED): fecha a
      // conexão também, para a próxima chamada recomeçar do zero.
      channel.on('close', () => {
        forget();
        connection.close().catch(() => undefined);
      });
      await declareTopology(channel);
      return { connection, channel };
    } catch (error) {
      await connection.close().catch(() => undefined);
      throw error;
    }
  }
}

/**
 * Declara exchange e filas, todas durable. assert* é idempotente: com os
 * mesmos argumentos não muda nada, então API e worker podem declarar juntos.
 */
async function declareTopology(channel: ConfirmChannel): Promise<void> {
  await channel.assertExchange(RESERVATIONS_DLX, 'direct', { durable: true });
  await channel.assertQueue(RESERVATIONS_DLQ, { durable: true });
  await channel.bindQueue(RESERVATIONS_DLQ, RESERVATIONS_DLX, RESERVATIONS_DLQ);
  await channel.assertQueue(RESERVATIONS_CREATED_QUEUE, {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': RESERVATIONS_DLX,
      'x-dead-letter-routing-key': RESERVATIONS_DLQ,
    },
  });
}
