import { INestApplication } from '@nestjs/common';
import { getConnectionToken } from '@nestjs/mongoose';
import { Connection } from 'mongoose';

/**
 * Apaga o banco do teste. Espera antes o Mongoose terminar de criar coleções e
 * índices, que ele faz em segundo plano ao subir: senão ele as recria depois
 * do drop e o banco sobra.
 */
export async function dropTestDatabase(app: INestApplication): Promise<void> {
  const conn = app.get<Connection>(getConnectionToken());
  await Promise.all(conn.modelNames().map((name) => conn.model(name).init()));
  await conn.dropDatabase();
}

/**
 * Aponta MONGO_URI para um banco só deste arquivo de teste, para que arquivos
 * rodando em paralelo não interfiram. Chame antes de compilar o AppModule.
 * O servidor vem de MONGO_TEST_URL (padrão: Mongo local na porta 27017).
 */
export function useTestDatabase(name: string): void {
  const server = process.env.MONGO_TEST_URL ?? 'mongodb://localhost:27017';
  process.env.MONGO_URI = `${server}/test-${name}-${process.pid}`;
}
