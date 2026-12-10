import './otel';
import { NestFactory } from '@nestjs/core';
import { JsonLogger } from '../telemetry/json-logger';
import { WorkerModule } from './worker.module';

/**
 * Worker de pagamento: contexto Nest sem servidor HTTP e sem porta. Em
 * SIGTERM/SIGINT fecha a conexão AMQP; mensagens sem ack voltam à fila.
 */
async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: new JsonLogger('worker'),
  });
  app.enableShutdownHooks();
}
void bootstrap();
