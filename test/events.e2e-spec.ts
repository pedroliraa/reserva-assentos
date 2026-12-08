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


  describe('GET /events/:id', () => {
    it('devolve o evento criado, com ETag da versão', async () => {
      const criado = await request(app.getHttpServer())
        .post('/events')
        .send({ name: 'Show', startsAt: '2027-01-01T20:00:00Z', rows: 2, seatsPerRow: 3 });

      const res = await request(app.getHttpServer()).get(`/events/${criado.body.id}`);

      expect(res.status).toBe(200);
      expect(res.headers.etag).toBe('"1"');
      expect(res.body.seats.total).toBe(6); // 2 x 3
      expect(res.body.seats.available).toBe(6); // nada reservado ainda
    });

    it('404 quando o evento não existe', async () => {
      const res = await request(app.getHttpServer()).get('/events/64b7f0f0f0f0f0f0f0f0f0f0');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('NOT_FOUND');
    });

    it('id inválido não vira 500', async () => {
      const res = await request(app.getHttpServer()).get('/events/abc');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('NOT_FOUND');
    });
  });

  describe('GET /events/:id/seats', () => {
    it('lista os assentos em ordem, todos AVAILABLE', async () => {
      const criado = await request(app.getHttpServer())
        .post('/events')
        .send({ name: 'Show', startsAt: '2027-01-01T20:00:00Z', rows: 2, seatsPerRow: 3 });

      const res = await request(app.getHttpServer()).get(`/events/${criado.body.id}/seats`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(6);
      expect(res.body[0]).toEqual({ id: 'A1', status: 'AVAILABLE', reservationId: null });
      expect(res.body[5].id).toBe('B3');
    });

    it('404 quando o evento não existe', async () => {
      const res= await request(app.getHttpServer()).get('/events/64b7f0f0f0f0f0f0f0f0f0f0/seats')
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('NOT_FOUND');
    });
  });
});

