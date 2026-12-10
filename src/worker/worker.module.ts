import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { EventsModule } from '../events/events.module';
import { MessagingModule } from '../messaging/messaging.module';
import {
  ReservationDoc,
  ReservationSchema,
} from '../reservations/reservation.model';
import { PaymentSimulator } from './payment-simulator';
import { PaymentProcessor } from './payment.processor';
import { QueueDepthGauge } from './queue-depth';
import { ReservationsConsumer } from './reservations.consumer';
import { Sweeper } from './sweeper';

/**
 * Processo do worker: Mongo e RabbitMQ, sem nada da API. Usa o domínio
 * compartilhado (EventSeatsRepository, ReservationDoc, MessagingModule).
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    MongooseModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        uri: config.get<string>('MONGO_URI'),
      }),
    }),
    MongooseModule.forFeature([
      { name: ReservationDoc.name, schema: ReservationSchema },
    ]),
    EventsModule,
    MessagingModule,
  ],
  providers: [
    PaymentSimulator,
    PaymentProcessor,
    QueueDepthGauge,
    ReservationsConsumer,
    Sweeper,
  ],
})
export class WorkerModule {}
