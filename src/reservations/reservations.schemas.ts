import { z } from 'zod';

/**
 * Corpo de POST /events/:eventId/reservations, igual ao ReservationCreate do
 * openapi.yaml: 1 a 6 assentos, sem repetidos, sem campos extras.
 */
export const createReservationSchema = z.strictObject({
  seatIds: z
    .array(z.string().regex(/^[A-Z][1-9][0-9]*$/))
    .min(1)
    .max(6)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'seatIds não pode ter assentos repetidos.',
    }),
});

export type CreateReservation = z.infer<typeof createReservationSchema>;

export type ReservationStatus = 'PENDING' | 'CONFIRMED' | 'CANCELLED';

/** Reserva como o cliente vê (Reservation no contrato). */
export interface ReservationResponse {
  id: string;
  eventId: string;
  seatIds: string[];
  status: ReservationStatus;
  createdAt: string;
  updatedAt: string;
}
