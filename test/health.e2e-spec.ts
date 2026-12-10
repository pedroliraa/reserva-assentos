import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request  from "supertest";
import { App } from "supertest/types";
import { AppModule } from "../src/api/app.module";
import { configureApp } from "../src/api/app.setup";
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
});
