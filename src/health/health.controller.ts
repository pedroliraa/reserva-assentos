import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Response } from 'express';
// Connection só como tipo: o Mongoose é CJS e, nos testes (Jest em ESM),
// ele não expõe Connection como export nomeado. A injeção vem do
// @InjectConnection(), não do tipo do parâmetro.
import { STATES, type Connection } from 'mongoose';

/** Corpo das rotas de saúde (Health no contrato). */
interface Health {
  status: 'ok' | 'unavailable';
}

@Controller('health')
export class HealthController {
  constructor(@InjectConnection() private readonly mongo: Connection) {}

  /** O processo responde: sempre 200, sem consultar dependências. */
  @Get('live')
  live(): Health {
    return { status: 'ok' };
  }

  /**
   * Pronto para tráfego só com o Mongo conectado. O 503 também usa o corpo
   * Health (não o `{ code, message }` de erro), por isso não lança exceção.
   */
  @Get('ready')
  ready(@Res({ passthrough: true }) res: Response): Health {
    if (this.mongo.readyState === STATES.connected) {
      return { status: 'ok' };
    }
    res.status(HttpStatus.SERVICE_UNAVAILABLE);
    return { status: 'unavailable' };
  }
}
