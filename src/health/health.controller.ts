import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Response } from 'express';
// Connection só como tipo: o Mongoose é CJS e, nos testes (Jest em ESM),
// ele não expõe Connection como export nomeado. A injeção vem do
// @InjectConnection(), não do tipo do parâmetro.
import { STATES, type Connection } from 'mongoose';
import { MongoIndexes } from './mongo-indexes';

/** Corpo das rotas de saúde (Health no contrato). */
interface Health {
  status: 'ok' | 'unavailable';
}

/** Tempo máximo da checagem dos índices: o healthcheck não pode travar. */
const INDEX_CHECK_TIMEOUT_MS = 2_000;

@Controller('health')
export class HealthController {
  constructor(
    @InjectConnection() private readonly mongo: Connection,
    private readonly indexes: MongoIndexes,
  ) {}

  /** O processo responde: sempre 200, sem consultar dependências. */
  @Get('live')
  live(): Health {
    return { status: 'ok' };
  }

  /**
   * Pronto para tráfego só com o Mongo conectado e todos os índices
   * declarados existindo no banco. O 503 também usa o corpo Health (não o
   * `{ code, message }` de erro), por isso não lança exceção.
   */
  @Get('ready')
  async ready(@Res({ passthrough: true }) res: Response): Promise<Health> {
    if (await this.isReady()) return { status: 'ok' };
    res.status(HttpStatus.SERVICE_UNAVAILABLE);
    return { status: 'unavailable' };
  }

  private async isReady(): Promise<boolean> {
    // Checa a conexão antes: desconectado, o Mongoose seguraria a consulta
    // dos índices até o bufferTimeoutMS (10 s).
    if (this.mongo.readyState !== STATES.connected) return false;
    try {
      const missing = await withTimeout(
        this.indexes.missing(),
        INDEX_CHECK_TIMEOUT_MS,
      );
      return missing.length === 0;
    } catch {
      return false;
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout de ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
