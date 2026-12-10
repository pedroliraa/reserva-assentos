import { Injectable } from '@nestjs/common';
import { AmqpConnection } from './amqp-connection';
import {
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
   */
  async publishReservationCreated(
    message: ReservationCreatedMessage,
  ): Promise<void> {
    const channel = await this.amqp.channel();
    await new Promise<void>((resolve, reject) => {
      channel.publish(
        '',
        RESERVATIONS_CREATED_QUEUE,
        Buffer.from(JSON.stringify(message)),
        {
          persistent: true,
          contentType: 'application/json',
          messageId: message.reservationId,
        },
        (error: unknown) => (error ? reject(toError(error)) : resolve()),
      );
    });
  }
}

function toError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error(`Publicação recusada pelo broker: ${String(error)}`);
}
