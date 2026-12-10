import { z } from 'zod';

/**
 * Corpo de POST /events, igual ao EventCreate do openapi.yaml.
 * strictObject recusa campos extras (additionalProperties: false).
 */
export const createEventSchema = z.strictObject({
  name: z.string().min(1).max(200),
  startsAt: z.iso.datetime({ offset: true }),
  rows: z.int().min(1).max(26),
  seatsPerRow: z.int().min(1).max(100),
});

export type CreateEvent = z.infer<typeof createEventSchema>;

/**
 * Corpo de PATCH /events/:id, igual ao EventPatch do openapi.yaml: name e/ou
 * startsAt, ao menos um (minProperties: 1), sem campos extras.
 */
export const updateEventSchema = createEventSchema
  .pick({ name: true, startsAt: true })
  .partial()
  .refine((body) => Object.keys(body).length > 0, {
    message: 'Informe name e/ou startsAt.',
  });

export type UpdateEvent = z.infer<typeof updateEventSchema>;

/** Contadores de assentos (SeatCounters no contrato). */
export interface SeatCounters {
  total: number;
  available: number;
  held: number;
  sold: number;
}

/** Evento como o cliente vê (Event no contrato). */
export interface EventResponse {
  id: string;
  name: string;
  startsAt: string;
  version: number;
  seats: SeatCounters;
}

/** Assento como o cliente vê (Seat no contrato). */
export interface SeatResponse {
  id: string;
  status: 'AVAILABLE' | 'HELD' | 'SOLD';
  reservationId: string | null;
}
