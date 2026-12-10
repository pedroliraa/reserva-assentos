// test/worker.e2e-spec.ts
// Precisa do RabbitMQ no ar (RABBITMQ_URL, padrão amqp://guest:guest@localhost:5672)
// e de nenhum outro consumidor na fila reservations.created: veja test/README.md.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Types } from 'mongoose';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/api/app.module';
import { configureApp } from '../src/api/app.setup';
import { AmqpConnection } from '../src/messaging/amqp-connection';
import { ReservationsPublisher } from '../src/messaging/reservations.publisher';
import { PaymentProcessor } from '../src/worker/payment.processor';
import { WorkerModule } from '../src/worker/worker.module';
import { dropTestDatabase, useTestDatabase } from './test-db';

const TIMEOUT_MS = 20_000;

describe('Worker (e2e)', () => {
  let app: INestApplication<App>;
  let worker: TestingModule | undefined;

  beforeAll(async () => {
    useTestDatabase('worker');
    process.env.RABBITMQ_URL ??= 'amqp://guest:guest@localhost:5672';
    process.env.PAYMENT_MIN_LATENCY_MS = '10';
    process.env.PAYMENT_MAX_LATENCY_MS = '50';
    // A varredura não deve interferir nestes testes.
    process.env.SWEEP_INTERVAL_SECONDS = '3600';

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  }, TIMEOUT_MS);

  afterEach(async () => {
    await worker?.close();
    worker = undefined;
  });

  afterAll(async () => {
    await dropTestDatabase(app);
    await app.close();
  });

  /** Sobe um WorkerModule com a taxa de recusa dada (0: aprova tudo, 1: recusa tudo). */
  const startWorker = async (declineRate: 0 | 1): Promise<TestingModule> => {
    process.env.PAYMENT_DECLINE_RATE = String(declineRate);
    const moduleRef = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await moduleRef.init();
    // Falha cedo e com a causa (ex.: ECONNREFUSED) se o RabbitMQ não estiver no ar.
    await moduleRef.get(AmqpConnection).channel();
    worker = moduleRef;
    return moduleRef;
  };

  const http = () => request(app.getHttpServer());

  const newEvent = async (): Promise<string> => {
    const res = await http()
      .post('/events')
      .send({
        name: 'Worker',
        startsAt: '2027-01-01T20:00:00Z',
        rows: 1,
        seatsPerRow: 5,
      })
      .expect(201);
    return res.body.id as string;
  };

  const reserve = async (eventId: string, seatIds: string[]) => {
    const res = await http()
      .post(`/events/${eventId}/reservations`)
      .set('Idempotency-Key', randomUUID())
      .send({ seatIds })
      .expect(201);
    expect(res.body.status).toBe('PENDING');
    return res.body as { id: string; eventId: string; status: string };
  };

  /** Repete o GET até a reserva sair de PENDING (até ~10 s). */
  const waitDecided = async (id: string) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const res = await http().get(`/reservations/${id}`).expect(200);
      if (res.body.status !== 'PENDING') {
        return res.body as { status: string; updatedAt: string };
      }
      if (Date.now() > deadline) {
        throw new Error(`Reserva ${id} continua PENDING após 10 s`);
      }
      await sleep(100);
    }
  };

  const seat = async (eventId: string, seatId: string) => {
    const res = await http().get(`/events/${eventId}/seats`).expect(200);
    return (res.body as { id: string; status: string }[]).find(
      (s) => s.id === seatId,
    );
  };

  const counters = async (eventId: string) => {
    const res = await http().get(`/events/${eventId}`).expect(200);
    return res.body.seats as {
      total: number;
      available: number;
      held: number;
      sold: number;
    };
  };

  it(
    'pagamento aprovado: reserva CONFIRMED e assento SOLD',
    async () => {
      await startWorker(0);
      const eventId = await newEvent();
      const { id } = await reserve(eventId, ['A1']);

      expect((await waitDecided(id)).status).toBe('CONFIRMED');
      expect(await seat(eventId, 'A1')).toEqual({
        id: 'A1',
        status: 'SOLD',
        reservationId: id,
      });
      expect(await counters(eventId)).toEqual({
        total: 5,
        available: 4,
        held: 0,
        sold: 1,
      });
    },
    TIMEOUT_MS,
  );

  it(
    'pagamento recusado: reserva CANCELLED e assento AVAILABLE',
    async () => {
      await startWorker(1);
      const eventId = await newEvent();
      const { id } = await reserve(eventId, ['A1', 'A2']);

      expect((await waitDecided(id)).status).toBe('CANCELLED');
      expect(await seat(eventId, 'A1')).toEqual({
        id: 'A1',
        status: 'AVAILABLE',
        reservationId: null,
      });
      expect(await seat(eventId, 'A2')).toEqual({
        id: 'A2',
        status: 'AVAILABLE',
        reservationId: null,
      });
      expect(await counters(eventId)).toEqual({
        total: 5,
        available: 5,
        held: 0,
        sold: 0,
      });
    },
    TIMEOUT_MS,
  );

  it(
    'a mesma mensagem entregue duas vezes não muda o resultado',
    async () => {
      const approving = await startWorker(0);
      const eventId = await newEvent();
      const reservation = await reserve(eventId, ['A3']);
      const message = { reservationId: reservation.id, eventId };

      // Segunda entrega enquanto a reserva ainda está PENDING: as duas
      // disputam a decisão e a venda dos assentos.
      await approving
        .get(ReservationsPublisher)
        .publishReservationCreated(message);
      const decided = await waitDecided(reservation.id);
      expect(decided.status).toBe('CONFIRMED');
      await sleep(500); // deixa a outra entrega terminar
      expect(await counters(eventId)).toEqual({
        total: 5,
        available: 4,
        held: 0,
        sold: 1,
      });

      // Nova entrega já decidida, num worker que recusaria qualquer pagamento:
      // pela fila e direto no processador. Nada pode mudar.
      await approving.close();
      worker = undefined;
      const declining = await startWorker(1);
      await declining
        .get(ReservationsPublisher)
        .publishReservationCreated(message);
      await declining
        .get(PaymentProcessor)
        .process(new Types.ObjectId(reservation.id));
      await sleep(500);

      const after = await http()
        .get(`/reservations/${reservation.id}`)
        .expect(200);
      expect(after.body.status).toBe('CONFIRMED');
      expect(after.body.updatedAt).toBe(decided.updatedAt);
      expect(await seat(eventId, 'A3')).toEqual({
        id: 'A3',
        status: 'SOLD',
        reservationId: reservation.id,
      });
      expect(await counters(eventId)).toEqual({
        total: 5,
        available: 4,
        held: 0,
        sold: 1,
      });
    },
    TIMEOUT_MS,
  );
});
