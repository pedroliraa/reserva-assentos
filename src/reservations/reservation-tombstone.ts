import { Model, Types } from 'mongoose';
import { ReservationDoc } from './reservation.model';

/**
 * Grava um tombstone (CANCELLED, aborted) com este _id só se a reserva não
 * existir: um upsert com $setOnInsert, decidido pelo _id único. Depois dele,
 * um insert atrasado da reserva falha por _id duplicado, então ela não
 * reaparece. true se gravou; false se já havia documento (real ou tombstone).
 */
export async function insertTombstoneIfMissing(
  reservations: Model<ReservationDoc>,
  id: Types.ObjectId,
  eventId: Types.ObjectId,
  seatIds: string[],
): Promise<boolean> {
  const now = new Date();
  const { upsertedCount } = await reservations
    .updateOne(
      { _id: id },
      {
        $setOnInsert: {
          eventId,
          seatIds,
          status: 'CANCELLED',
          aborted: true,
          createdAt: now,
          updatedAt: now,
        },
      },
      // timestamps: false porque o Mongoose acrescentaria
      // $set: { updatedAt } e alteraria a reserva quando ela já existe.
      { upsert: true, timestamps: false },
    )
    .exec();
  return upsertedCount === 1;
}
