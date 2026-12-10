/** Fila das reservas criadas: a API publica, o worker de pagamento consome. */
export const RESERVATIONS_CREATED_QUEUE = 'reservations.created';

/** Exchange para onde vão as mensagens rejeitadas da fila principal. */
export const RESERVATIONS_DLX = 'reservations.dlx';

/** Fila de mortos: mensagens que o worker rejeitou sem requeue. */
export const RESERVATIONS_DLQ = 'reservations.dlq';

/** Corpo da mensagem publicada em RESERVATIONS_CREATED_QUEUE. */
export interface ReservationCreatedMessage {
  reservationId: string;
  eventId: string;
}
