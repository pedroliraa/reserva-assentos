import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/api/app.module';
import { configureApp } from '../src/api/app.setup';
import { dropTestDatabase, useTestDatabase } from './test-db';

/**
 * Confere a API contra o openapi.yaml: validações (400), formato dos erros,
 * formato dos corpos de sucesso e headers. Cada caso aponta a regra do contrato.
 */
describe('Contrato openapi.yaml (e2e)', () => {
  let app: INestApplication<App>;
  const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
  const base = { name: 'Show', startsAt: '2027-03-10T20:00:00Z', rows: 2, seatsPerRow: 3 };

  beforeAll(async () => {
    useTestDatabase('contract');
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

  const http = () => request(app.getHttpServer());
  const novoEvento = async () => (await http().post('/events').send(base)).body.id as string;
  const reservar = (id: string, body: unknown, key = 'k-' + Math.random()) =>
    http().post(`/events/${id}/reservations`).set('Idempotency-Key', key).send(body as object);
  const ehErro = (body: { code?: unknown; message?: unknown }) => {
    expect(typeof body.code).toBe('string');
    expect(typeof body.message).toBe('string');
  };

  describe('POST /events (EventCreate)', () => {
    const invalidos: [string, object][] = [
      ['rows 0', { ...base, rows: 0 }],
      ['rows 27', { ...base, rows: 27 }],
      ['rows fracionário', { ...base, rows: 1.5 }],
      ['rows string', { ...base, rows: '2' }],
      ['seatsPerRow 0', { ...base, seatsPerRow: 0 }],
      ['seatsPerRow 101', { ...base, seatsPerRow: 101 }],
      ['name vazio', { ...base, name: '' }],
      ['name com 201 caracteres', { ...base, name: 'a'.repeat(201) }],
      ['startsAt inválido', { ...base, startsAt: 'ontem' }],
      ['campo extra', { ...base, extra: 1 }],
      ['campo ausente', { name: 'x' }],
    ];
    it.each(invalidos)('400 VALIDATION_ERROR: %s', async (_nome, corpo) => {
      const res = await http().post('/events').send(corpo);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      ehErro(res.body);
    });

    it('400 com JSON malformado, no formato { code, message }', async () => {
      const res = await http().post('/events').set('Content-Type', 'application/json').send('{nope');
      expect(res.status).toBe(400);
      ehErro(res.body);
    });

    it('aceita os limites: 26 fileiras x 100 assentos e 1 x 1', async () => {
      const grande = await http().post('/events').send({ ...base, rows: 26, seatsPerRow: 100 });
      expect(grande.status).toBe(201);
      expect(grande.body.seats.total).toBe(2600);
      const pequeno = await http().post('/events').send({ ...base, rows: 1, seatsPerRow: 1 });
      expect(pequeno.status).toBe(201);
    });

    it('201 devolve exatamente o schema Event e o ETag da version', async () => {
      const res = await http().post('/events').send(base);
      expect(res.status).toBe(201);
      expect(Object.keys(res.body).sort()).toEqual(['id', 'name', 'seats', 'startsAt', 'version']);
      expect(Object.keys(res.body.seats).sort()).toEqual(['available', 'held', 'sold', 'total']);
      expect(res.body.startsAt).toMatch(ISO);
      expect(res.headers.etag).toBe('"1"');
    });
  });

  describe('PATCH /events/:id (EventPatch)', () => {
    it.each([
      ['campo extra', { rows: 3 }],
      ['startsAt inválido', { startsAt: 'x' }],
      ['name vazio', { name: '' }],
      ['corpo vazio', {}],
    ])('400 VALIDATION_ERROR: %s', async (_nome, corpo) => {
      const id = await novoEvento();
      const res = await http().patch(`/events/${id}`).set('If-Match', '"1"').send(corpo);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    });

    it('428 PRECONDITION_REQUIRED sem If-Match, 412 VERSION_MISMATCH com versão velha', async () => {
      const id = await novoEvento();
      const sem = await http().patch(`/events/${id}`).send({ name: 'N' });
      expect(sem.status).toBe(428);
      expect(sem.body.code).toBe('PRECONDITION_REQUIRED');
      const velha = await http().patch(`/events/${id}`).set('If-Match', '"9"').send({ name: 'N' });
      expect(velha.status).toBe(412);
      expect(velha.body.code).toBe('VERSION_MISMATCH');
    });

    it('200: edita só o nome ou só a data, version +1 e ETag novo', async () => {
      const id = await novoEvento();
      const a = await http().patch(`/events/${id}`).set('If-Match', '"1"').send({ name: 'Novo' });
      expect(a.status).toBe(200);
      expect(a.body.name).toBe('Novo');
      expect(a.headers.etag).toBe('"2"');
      const b = await http()
        .patch(`/events/${id}`)
        .set('If-Match', a.headers.etag)
        .send({ startsAt: '2028-01-01T10:00:00Z' });
      expect(b.status).toBe(200);
      expect(b.body.name).toBe('Novo');
      expect(b.body.startsAt).toBe('2028-01-01T10:00:00.000Z');
      expect(b.body.version).toBe(3);
    });

    it('reservas não mudam version nem ETag', async () => {
      const id = await novoEvento();
      await reservar(id, { seatIds: ['A1'] });
      const res = await http().get(`/events/${id}`);
      expect(res.body.version).toBe(1);
      expect(res.headers.etag).toBe('"1"');
      expect(res.body.seats).toEqual({ total: 6, available: 5, held: 1, sold: 0 });
    });
  });

  describe('GET /events/:id/seats (Seat)', () => {
    it('cada assento tem id, status e reservationId (null quando AVAILABLE)', async () => {
      const id = await novoEvento();
      const res = await reservar(id, { seatIds: ['A2'] });
      const seats = (await http().get(`/events/${id}/seats`)).body as {
        id: string;
        status: string;
        reservationId: string | null;
      }[];
      expect(seats.map((s) => s.id)).toEqual(['A1', 'A2', 'A3', 'B1', 'B2', 'B3']);
      for (const s of seats) expect(Object.keys(s).sort()).toEqual(['id', 'reservationId', 'status']);
      expect(seats[0]).toEqual({ id: 'A1', status: 'AVAILABLE', reservationId: null });
      expect(seats[1]).toEqual({ id: 'A2', status: 'HELD', reservationId: res.body.id });
    });
  });

  describe('POST /events/:id/reservations (ReservationCreate)', () => {
    const invalidos: [string, unknown][] = [
      ['lista vazia', { seatIds: [] }],
      ['mais de 6 assentos', { seatIds: ['A1', 'A2', 'A3', 'B1', 'B2', 'B3', 'C1'] }],
      ['assento repetido', { seatIds: ['A1', 'A1'] }],
      ['padrão inválido (minúscula)', { seatIds: ['a1'] }],
      ['padrão inválido (A0)', { seatIds: ['A0'] }],
      ['seatIds ausente', {}],
      ['campo extra', { seatIds: ['A1'], extra: 1 }],
      ['assento inexistente no evento', { seatIds: ['Z9'] }],
      ['assento além da fileira (A4 em evento de 3)', { seatIds: ['A4'] }],
    ];
    it.each(invalidos)('400 VALIDATION_ERROR: %s', async (_nome, corpo) => {
      const id = await novoEvento();
      const res = await reservar(id, corpo);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    });

    it('Idempotency-Key: 400 sem header, 400 com 65 caracteres, 201 com 64', async () => {
      const id = await novoEvento();
      const sem = await http().post(`/events/${id}/reservations`).send({ seatIds: ['A1'] });
      expect(sem.status).toBe(400);
      expect((await reservar(id, { seatIds: ['A1'] }, 'k'.repeat(65))).status).toBe(400);
      expect((await reservar(id, { seatIds: ['A1'] }, 'k'.repeat(64))).status).toBe(201);
    });

    it('201 devolve exatamente o schema Reservation, com PENDING e datas ISO', async () => {
      const id = await novoEvento();
      const res = await reservar(id, { seatIds: ['B1', 'B2'] });
      expect(res.status).toBe(201);
      expect(Object.keys(res.body).sort()).toEqual(
        ['createdAt', 'eventId', 'id', 'seatIds', 'status', 'updatedAt'],
      );
      expect(res.body.eventId).toBe(id);
      expect(res.body.seatIds).toEqual(['B1', 'B2']);
      expect(res.body.status).toBe('PENDING');
      expect(res.body.createdAt).toMatch(ISO);
      expect(res.body.updatedAt).toMatch(ISO);
    });

    it('reenvio com os assentos em outra ordem é o mesmo corpo: mesma reserva', async () => {
      const id = await novoEvento();
      const a = await reservar(id, { seatIds: ['B1', 'B2'] }, 'ordem');
      const b = await reservar(id, { seatIds: ['B2', 'B1'] }, 'ordem');
      expect(b.status).toBe(201);
      expect(b.body.id).toBe(a.body.id);
    });

    it('409 SEAT_UNAVAILABLE com assento ocupado, no formato { code, message }', async () => {
      const id = await novoEvento();
      await reservar(id, { seatIds: ['A1'] });
      const res = await reservar(id, { seatIds: ['A2', 'A1'] });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SEAT_UNAVAILABLE');
      ehErro(res.body);
    });
  });

  describe('erros em geral', () => {
    it('404 NOT_FOUND com { code, message } para evento, reserva e rota inexistentes', async () => {
      const zero = '000000000000000000000000';
      for (const [metodo, caminho] of [
        ['get', `/events/${zero}`],
        ['get', '/events/abc'],
        ['get', `/events/${zero}/seats`],
        ['get', `/reservations/${zero}`],
        ['get', '/reservations/abc'],
        ['get', '/nada'],
      ] as const) {
        const res = await http()[metodo](caminho);
        expect(res.status).toBe(404);
        expect(res.body.code).toBe('NOT_FOUND');
        ehErro(res.body);
      }
      const post = await reservar(zero, { seatIds: ['A1'] });
      expect(post.status).toBe(404);
      const patch = await http().patch(`/events/${zero}`).set('If-Match', '"1"').send({ name: 'x' });
      expect(patch.status).toBe(404);
    });

    it('health: live e ready devolvem { status: "ok" }', async () => {
      for (const rota of ['/health/live', '/health/ready']) {
        const res = await http().get(rota);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'ok' });
      }
    });
  });
});
