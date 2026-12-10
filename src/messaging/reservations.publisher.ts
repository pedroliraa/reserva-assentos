import { Injectable } from '@nestjs/common';
import { withPublishSpan } from '../telemetry/amqp-tracing';
import { AmqpConnection } from './amqp-connection';
import {
  ATTEMPT_HEADER,
  RESERVATIONS_CREATED_QUEUE,
  type ReservationCreatedMessage,
} from './messaging.constants';

@Injectable()
export class ReservationsPublisher {
  constructor(private readonly amqp: AmqpConnection) {}

  /**
   * Publica na fila pela exchange padrão e só resolve quando o broker
   * confirma (ack). persistent: o broker grava a mensagem em disco antes do
   * ack. Rejeita em nack, canal fechado ou broker inacessível.
   * `attempt` > 1 só quando o worker republica após um erro.
   */
  async publishReservationCreated(
    message: ReservationCreatedMessage,
    attempt = 1,
  ): Promise<void> {
    const channel = await this.amqp.channel();
    await withPublishSpan(
      RESERVATIONS_CREATED_QUEUE,
      { [ATTEMPT_HEADER]: attempt },
      (headers) =>
        new Promise<void>((resolve, reject) => {
          channel.publish(
            '',
            RESERVATIONS_CREATED_QUEUE,
            Buffer.from(JSON.stringify(message)),
            {
              persistent: true,
              contentType: 'application/json',
              messageId: message.reservationId,
              headers,
            },
            (error: unknown) => (error ? reject(toError(error)) : resolve()),
          );
        }),
    );
  }
}

function toError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error(`Publicação recusada pelo broker: ${String(error)}`);
}
