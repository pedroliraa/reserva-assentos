import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { EventsModule } from '../events/events.module';
import { MessagingModule } from '../messaging/messaging.module';
import {
  IdempotencyKeyDoc,
  IdempotencyKeySchema,
} from './idempotency-key.model';
import { IdempotencyKeysRepository } from './idempotency-keys.repository';
import { ReservationDoc, ReservationSchema } from './reservation.model';
import { ReservationsController } from './reservations.controller';
import { ReservationsService } from './reservations.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ReservationDoc.name, schema: ReservationSchema },
      { name: IdempotencyKeyDoc.name, schema: IdempotencyKeySchema },
    ]),
    EventsModule,
    MessagingModule,
  ],
  controllers: [ReservationsController],
  providers: [ReservationsService, IdempotencyKeysRepository],
})
export class ReservationsModule {}
