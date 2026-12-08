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
