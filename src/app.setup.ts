import { INestApplication, StandardSchemaValidationPipe } from '@nestjs/common';
import { ErrorFilter } from './common/error.filter';

/**
 * Configuração HTTP comum ao main.ts e aos testes e2e. O app de teste não
 * executa o main.ts: o que ficasse só lá estaria ausente nos testes.
 */
export function configureApp(app: INestApplication): void {
  app.useGlobalPipes(new StandardSchemaValidationPipe());
  app.useGlobalFilters(new ErrorFilter());
}
