# Testes

| Comando | O que roda | Precisa de |
|---|---|---|
| `npm test` | A suíte inteira: unitários e depois e2e | MongoDB e RabbitMQ |
| `npm run test:unit` | Só os unitários (`src/**/*.spec.ts`), sem banco nem fila | nada |
| `npm run test:e2e` | e2e (`test/*.e2e-spec.ts`): API e worker de verdade, com Supertest | MongoDB e RabbitMQ |
| `scripts/chaos-full.sh` | Caos com o compose no ar: derruba worker e API sob carga | compose completo |
| `scripts/chaos.sh` | Caos do desafio (k6 em contêiner): derruba um worker | compose completo |

## e2e: MongoDB e RabbitMQ

- **MongoDB**: `MONGO_TEST_URL` (padrão `mongodb://localhost:27017`). Cada arquivo usa um banco próprio, `test-<nome>-<pid>`, apagado no fim (`test/test-db.ts`).
- **Atenção**: com o compose no ar, os workers dele consomem a mesma fila e roubam as mensagens do e2e do worker. Rode `docker compose stop worker` antes do `npm test` local.
- **RabbitMQ**: `RABBITMQ_URL` (padrão `amqp://guest:guest@localhost:5672`). O jeito mais simples é subir só ele pelo compose:

  ```bash
  docker compose up -d rabbitmq
  ```

  `test/worker.e2e-spec.ts` sobe a API e o `WorkerModule` no mesmo processo e espera a reserva sair de `PENDING`; sem RabbitMQ ele falha no `beforeAll` com `ECONNREFUSED`. Os outros e2e passam sem RabbitMQ: a API só registra em log que não publicou.
- **Nenhum outro consumidor na fila** `reservations.created` durante o e2e do worker. Se os workers do compose estiverem no ar, eles pegam as mensagens do teste, não acham a reserva (estão em outro banco) e as descartam, e o teste fica esperando até dar timeout. Pare-os antes: `docker compose stop worker`.
- As mensagens publicadas pelos outros e2e (bancos de teste diferentes) podem ser consumidas pelo worker do teste e descartadas com o log `Reserva ... não existe`. É esperado.

## Windows (Git Bash)

O `scripts/chaos.sh` do desafio precisa de `MSYS_NO_PATHCONV=1 bash scripts/chaos.sh`: sem isso o Git Bash converte o caminho `/scripts/chaos.js`, que é de dentro do contêiner do k6.
