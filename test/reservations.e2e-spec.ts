// test/reservations.e2e-spec.ts
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/api/app.module';
import { configureApp } from '../src/api/app.setup';
import { dropTestDatabase, useTestDatabase } from './test-db';
import type { Connection } from 'mongoose'; // só tipo: no Jest em ESM o import comum quebra
import { getConnectionToken } from '@nestjs/mongoose';

describe('Reservations (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    useTestDatabase('reservations');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await dropTestDatabase(app);
    await app.close();
  });

  const novoEvento = async (rows = 2, seatsPerRow = 3) => {
    const res = await request(app.getHttpServer())
      .post('/events')
      .send({ name: 'Show', startsAt: '2027-01-01T20:00:00Z', rows, seatsPerRow });
    return res.body.id as string;
  };

  const reservar = (id: string, seatIds: string[], key: string = randomUUID()) =>
    request(app.getHttpServer())
      .post(`/events/${id}/reservations`)
      .set('Idempotency-Key', key)
      .send({ seatIds });

  const contadores = async (id: string) =>
    (await request(app.getHttpServer()).get(`/events/${id}`)).body.seats;

  describe('quando a gravação da reserva falha', () => {
    it('500 e os assentos são liberados (reserva não gravada)', async () => {
      const id = await novoEvento();
      const antes = await contadores(id);

      const conn = app.get<Connection>(getConnectionToken());
      await conn.db!.command({
        collMod: 'reservations',
        validator: { status: { $ne: 'PENDING' } }, // recusa a PENDING, aceita a CANCELLED
        validationAction: 'error',
      });
      try {
        const res = await reservar(id, ['A1', 'A2']);
        expect(res.status).toBe(500);
        expect(res.body.code).toBe('INTERNAL_ERROR');

        const seats = await request(app.getHttpServer()).get(`/events/${id}/seats`);
        const a1 = seats.body.find((s: { id: string }) => s.id === 'A1');
        expect(a1.status).toBe('AVAILABLE');
        expect(await contadores(id)).toEqual(antes);
      } finally {
        await conn.db!.command({ collMod: 'reservations', validator: {} });
      }
    });

    it('500 e, na dúvida, os assentos continuam HELD (nem a marcação CANCELLED grava)', async () => {
      const id = await novoEvento();

      const conn = app.get<Connection>(getConnectionToken());
      await conn.db!.command({
        collMod: 'reservations',
        validator: { $expr: { $eq: [1, 0] } }, // recusa tudo
        validationAction: 'error',
      });
      try {
        const res = await reservar(id, ['A1', 'A2']);
        expect(res.status).toBe(500);

        const seats = await request(app.getHttpServer()).get(`/events/${id}/seats`);
        const a1 = seats.body.find((s: { id: string }) => s.id === 'A1');
        expect(a1.status).toBe('HELD'); // fica preso de propósito: nunca vender duas vezes
        expect(await contadores(id)).toEqual({ total: 6, available: 4, held: 2, sold: 0 });
      } finally {
        await conn.db!.command({ collMod: 'reservations', validator: {} });
      }
    });
  });

  describe('POST /events/:id/reservations', () => {
    it('201 cria reserva PENDING e marca os assentos como HELD', async () => {
      const id = await novoEvento();
      const res = await reservar(id, ['A1', 'A2']);

      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        id: expect.any(String),
        eventId: id,
        seatIds: ['A1', 'A2'],
        status: 'PENDING',
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      });
      expect(await contadores(id)).toEqual({ total: 6, available: 4, held: 2, sold: 0 });

      const evento = await request(app.getHttpServer()).get(`/events/${id}`);
      expect(evento.body.version).toBe(1); // reservas nunca alteram a version

      const seats = await request(app.getHttpServer()).get(`/events/${id}/seats`);
      const a1 = seats.body.find((s: { id: string }) => s.id === 'A1');
      expect(a1).toEqual({ id: 'A1', status: 'HELD', reservationId: res.body.id });
    });

    it('409 SEAT_UNAVAILABLE e nenhum assento é reservado (tudo-ou-nada)', async () => {
      const id = await novoEvento();
      await reservar(id, ['A1']).expect(201);

      const res = await reservar(id, ['A2', 'A1']); // A2 livre, A1 já ocupado
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SEAT_UNAVAILABLE');

      const seats = await request(app.getHttpServer()).get(`/events/${id}/seats`);
      const a2 = seats.body.find((s: { id: string }) => s.id === 'A2');
      expect(a2.status).toBe('AVAILABLE');
      expect((await contadores(id)).held).toBe(1);
    });

    it('400 para assento que não existe no evento (enunciado: inexistente = 400)', async () => {
      const id = await novoEvento();
      const res = await reservar(id, ['Z99']);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    });

    it('400 e nada reservado quando um assento existe e outro não (tudo-ou-nada)', async () => {
      const id = await novoEvento();
      const res = await reservar(id, ['A1', 'Z99']);
      expect(res.status).toBe(400);
      expect((await contadores(id)).held).toBe(0);
    });

    it('400 sem Idempotency-Key', async () => {
      const id = await novoEvento();
      const res = await request(app.getHttpServer())
        .post(`/events/${id}/reservations`)
        .send({ seatIds: ['A1'] });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    });

    it('400 com Idempotency-Key de 65 caracteres', async () => {
      const id = await novoEvento();
      const res = await reservar(id, ['A1'], 'x'.repeat(65));
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    });

    it('400 com campo extra no corpo', async () => {
      const id = await novoEvento();
      const res = await request(app.getHttpServer())
        .post(`/events/${id}/reservations`)
        .set('Idempotency-Key', randomUUID())
        .send({ seatIds: ['A1'], extra: true });
      expect(res.status).toBe(400);
    });

    it.each([
      ['lista vazia', []],
      ['mais de 6 assentos', ['A1', 'A2', 'A3', 'B1', 'B2', 'B3', 'B4']],
      ['assentos repetidos', ['A1', 'A1']],
      ['formato inválido', ['a1']],
    ])('400 VALIDATION_ERROR com %s', async (_caso, seatIds) => {
      const id = await novoEvento();
      const res = await reservar(id, seatIds);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    });

    it('404 evento inexistente', async () => {
      const res = await reservar('64b7f0f0f0f0f0f0f0f0f0f0', ['A1']);
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('NOT_FOUND');
    });

    it('20 reservas simultâneas do mesmo assento: só uma vence', async () => {
      const id = await novoEvento();
      const respostas = await Promise.all(Array.from({ length: 20 }, () => reservar(id, ['A1'])));
      const status = respostas.map((r) => r.status);
      expect(status.filter((s) => s === 201)).toHaveLength(1);
      expect(status.filter((s) => s === 409)).toHaveLength(19);
      expect(await contadores(id)).toEqual({ total: 6, available: 5, held: 1, sold: 0 });
    });
  });

  describe('idempotência', () => {
    it('reenvio com a mesma chave e corpo devolve 201 com a mesma reserva', async () => {
      const id = await novoEvento();
      const key = randomUUID();
      const primeira = await reservar(id, ['A1', 'A2'], key);
      const segunda = await reservar(id, ['A1', 'A2'], key);

      expect(primeira.status).toBe(201);
      expect(segunda.status).toBe(201);
      expect(segunda.body.id).toBe(primeira.body.id);
      expect((await contadores(id)).held).toBe(2); // não reservou duas vezes
    });

    it('reenvios simultâneos com a mesma chave criam uma única reserva', async () => {
      const id = await novoEvento();
      const key = randomUUID();
      const respostas = await Promise.all(
        Array.from({ length: 10 }, () => reservar(id, ['A1', 'A2'], key)),
      );

      for (const r of respostas) {
        expect([201, 409]).toContain(r.status);
        if (r.status === 409) expect(r.body.code).toBe('IDEMPOTENCY_KEY_IN_PROGRESS');
      }
      const ids = new Set(respostas.filter((r) => r.status === 201).map((r) => r.body.id));
      expect(ids.size).toBe(1);
      expect((await contadores(id)).held).toBe(2);

      const depois = await reservar(id, ['A1', 'A2'], key); // já concluída
      expect(depois.status).toBe(201);
      expect(ids.has(depois.body.id)).toBe(true);
    });

    it('422 IDEMPOTENCY_KEY_REUSED com a mesma chave e corpo diferente', async () => {
      const id = await novoEvento();
      const key = randomUUID();
      await reservar(id, ['A1'], key).expect(201);

      const res = await reservar(id, ['A2'], key);
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('IDEMPOTENCY_KEY_REUSED');

      const seats = await request(app.getHttpServer()).get(`/events/${id}/seats`);
      const a2 = seats.body.find((s: { id: string }) => s.id === 'A2');
      expect(a2.status).toBe('AVAILABLE'); // a segunda tentativa não reservou nada
    });
  });

  describe('GET /reservations/:id', () => {
    it('200 devolve a reserva criada', async () => {
      const id = await novoEvento(1, 3);
      const reserva = await reservar(id, ['A1']);

      const res = await request(app.getHttpServer()).get(`/reservations/${reserva.body.id}`);
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(reserva.body.id);
      expect(res.body.status).toBe('PENDING');
    });

    it('404 reserva inexistente ou id inválido', async () => {
      const a = await request(app.getHttpServer()).get('/reservations/64b7f0f0f0f0f0f0f0f0f0f0');
      const b = await request(app.getHttpServer()).get('/reservations/abc');
      expect(a.status).toBe(404);
      expect(b.status).toBe(404);
    });
  });
});
