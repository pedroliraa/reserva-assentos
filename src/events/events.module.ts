import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { EventDoc, EventSchema } from './event.model';
import { EventSeatsDoc, EventSeatsSchema } from './event-seats.model';
import { EventsController } from './events.controller';
import { EventsService } from './events.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: EventDoc.name, schema: EventSchema },
      { name: EventSeatsDoc.name, schema: EventSeatsSchema },
    ]),
  ],
  controllers: [EventsController],
  providers: [EventsService],
})
export class EventsModule {}
