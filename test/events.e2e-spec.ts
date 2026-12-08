import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { dropTestDatabase, useTestDatabase } from './test-db';

describe('POST /events (e2e)', () => {
  let app: INestApplication<App>;

  const valid = {
    name: 'Show de teste',
    startsAt: '2026-12-20T20:00:00Z',
    rows: 3,
    seatsPerRow: 4,
  };

  beforeAll(async () => {
    useTestDatabase('events');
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

  it('cria o evento com version 1, contadores e ETag', async () => {
    const res = await request(app.getHttpServer())
      .post('/events')
      .send(valid)
      .expect(201);

    expect(res.headers.etag).toBe('"1"');
    expect(res.body).toEqual({
      id: expect.any(String),
      name: 'Show de teste',
      startsAt: '2026-12-20T20:00:00.000Z',
      version: 1,
      seats: { total: 12, available: 12, held: 0, sold: 0 },
    });
  });

  it.each([
    ['campo obrigatório faltando', { ...valid, name: undefined }],
    ['name vazio', { ...valid, name: '' }],
    ['rows acima de 26', { ...valid, rows: 27 }],
    ['seatsPerRow zero', { ...valid, seatsPerRow: 0 }],
    ['rows não inteiro', { ...valid, rows: 1.5 }],
    ['startsAt que não é data', { ...valid, startsAt: 'amanhã' }],
    ['campo extra', { ...valid, price: 10 }],
  ])('responde 400 VALIDATION_ERROR com %s', async (_case, body) => {
    const res = await request(app.getHttpServer())
      .post('/events')
      .send(body)
      .expect(400);

    expect(res.body).toEqual({
      code: 'VALIDATION_ERROR',
      message: expect.any(String),
    });
  });
});
