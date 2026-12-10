import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';

/**
 * Worker de pagamento: contexto Nest sem servidor HTTP e sem porta. Em
 * SIGTERM/SIGINT fecha a conexão AMQP; mensagens sem ack voltam à fila.
 */
async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks();
}
void bootstrap();
