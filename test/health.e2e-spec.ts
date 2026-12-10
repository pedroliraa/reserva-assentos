import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request  from "supertest";
import { App } from "supertest/types";
import { getConnectionToken } from "@nestjs/mongoose";
import type { Connection } from "mongoose"; // só tipo: no Jest em ESM o import comum quebra
import { AppModule } from "../src/api/app.module";
import { configureApp } from "../src/api/app.setup";
import { IdempotencyKeyDoc } from "../src/reservations/idempotency-key.model";
import { dropTestDatabase, useTestDatabase } from "./test-db";

describe('Health (e2e)', () => {
    let app: INestApplication<App>;

    beforeAll(async () => {
        useTestDatabase('health');
        const moduleRef = await Test.createTestingModule({
            imports: [AppModule],
        }).compile();
        app = moduleRef.createNestApplication();
        configureApp(app);
        await app.init();
    });

    afterAll(async () => {
        await dropTestDatabase(app);
        await app.close();
    });

    it('live responde ok', async () => {
        const res = await request(app.getHttpServer()).get('/health/live');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'ok'});
    });

    it('ready responde ok com o Mongo conectado', async () => {
        const res = await request(app.getHttpServer()).get('/health/ready');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'ok' });
    });

    it('ready responde 503 sem o índice único de idempotency_keys e 200 quando ele volta', async () => {
        const keys = app.get<Connection>(getConnectionToken()).model(IdempotencyKeyDoc.name);
        await keys.collection.dropIndex('eventId_1_key_1');

        const semIndice = await request(app.getHttpServer()).get('/health/ready');
        expect(semIndice.status).toBe(503);
        expect(semIndice.body).toEqual({ status: 'unavailable' });

        await keys.createIndexes();

        const comIndice = await request(app.getHttpServer()).get('/health/ready');
        expect(comIndice.status).toBe(200);
        expect(comIndice.body).toEqual({ status: 'ok' });
    });
});
