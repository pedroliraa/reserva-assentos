import { Module } from '@nestjs/common';
import { AmqpConnection } from './amqp-connection';
import { ReservationsPublisher } from './reservations.publisher';

/** RabbitMQ compartilhado entre a API (publica) e o worker (consome). */
@Module({
  providers: [AmqpConnection, ReservationsPublisher],
  exports: [AmqpConnection, ReservationsPublisher],
})
export class MessagingModule {}
