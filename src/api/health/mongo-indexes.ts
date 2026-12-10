import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
// Connection só como tipo (ver health.controller.ts).
import type { Connection } from 'mongoose';

/**
 * Os índices declarados nos schemas (ex. o único de idempotency_keys) são
 * criados pelo Mongoose em segundo plano. Sem o índice único, duas requisições
 * com a mesma Idempotency-Key podem gravar duas chaves, e a criação do índice
 * depois falha: a idempotência ficaria desligada sem aviso.
 */
@Injectable()
export class MongoIndexes implements OnApplicationBootstrap {
  constructor(@InjectConnection() private readonly mongo: Connection) {}

  /**
   * A subida do app espera os índices existirem: app.init() e app.listen()
   * só terminam depois disso. Se a criação falhar (ex. chaves duplicadas), o
   * app não sobe, em vez de rodar sem a garantia.
   */
  async onApplicationBootstrap(): Promise<void> {
    await Promise.all(
      this.mongo.modelNames().map((name) => this.mongo.model(name).init()),
    );
  }

  /**
   * Coleções com índice declarado que não existe no banco, conferido no
   * próprio Mongo (diffIndexes), não em estado do processo: pega também um
   * índice apagado ou que falhou depois da subida.
   */
  async missing(): Promise<string[]> {
    const names = this.mongo.modelNames();
    const diffs = await Promise.all(
      names.map((name) => this.mongo.model(name).diffIndexes()),
    );
    return names.filter((_, i) => diffs[i].toCreate.length > 0);
  }
}
