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
  // SIGTERM: o Nest para de aceitar conexões, espera as requisições em andamento
  // e só então fecha Mongo e RabbitMQ.
  app.enableShutdownHooks();
  await app.listen(process.env.PORT ?? 3000);

  // O nginx reaproveita conexões ociosas com a API (keepalive). O Node fecha
  // conexão ociosa após 5 s por padrão; se fechar justo quando o nginx reusa,
  // o nginx devolve 502 e não reenvia POST/PATCH. Com o Node esperando mais que
  // o nginx (keepalive_timeout 30s no upstream), quem fecha primeiro é o nginx.
  const server = app.getHttpServer() as {
    keepAliveTimeout: number;
    headersTimeout: number;
  };
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
}
void bootstrap();
