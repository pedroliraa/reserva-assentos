import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { MongoIndexes } from './mongo-indexes';

@Module({
  controllers: [HealthController],
  providers: [MongoIndexes],
})
export class HealthModule {}
