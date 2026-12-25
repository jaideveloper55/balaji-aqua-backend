import { JarEntryType } from '@prisma/client';

/** No empties collected for this many days = overdue. Same as the frontend's OVERDUE_DAYS. */
export const OVERDUE_DAYS = 14;

export interface JarMove {
  type: JarEntryType;
  given: number;
  collected: number;
  quantity: number;
  customerId: string | null;
}

/** Change in the jars the customer holds. */
export const customerChange = (m: JarMove) => {
  if (!m.customerId) return 0;
  return m.type === JarEntryType.VISIT ? m.given - m.collected : -m.quantity;
};

/** Change in the jars standing in the plant. */
export const plantChange = (m: JarMove) => {
  if (m.type === JarEntryType.VISIT) return m.collected - m.given;
  if (m.type === JarEntryType.ADDED) return m.quantity;
  return m.customerId ? 0 : -m.quantity; // at a customer it never was in the plant
};

export type JarStatus = 'overdue' | 'high' | 'ok' | 'clear';

export function jarStatus(
  held: number,
  limit: number | null,
  daysWaiting: number | null,
): JarStatus {
  if (held <= 0) return 'clear';
  if ((daysWaiting ?? 0) >= OVERDUE_DAYS) return 'overdue';
  return limit !== null && held > limit ? 'high' : 'ok';
}

/** Lowest balance while replaying `changes` (oldest first) from `opening`. */
export function lowestBalance(opening: number, changes: number[]) {
  let balance = opening;
  let lowest = opening;
  for (const change of changes) {
    balance += change;
    lowest = Math.min(lowest, balance);
  }
  return lowest;
}
