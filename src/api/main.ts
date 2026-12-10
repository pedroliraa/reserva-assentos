import './otel';
import { NestFactory } from '@nestjs/core';
import { JsonLogger } from '../telemetry/json-logger';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    logger: new JsonLogger('api'),
  });
  configureApp(app);
  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();
