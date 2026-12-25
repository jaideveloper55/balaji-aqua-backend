import { PaymentMode, Prisma, Role } from '@prisma/client';
import type { MobilePaymentDto } from './dto/mobile-payment.dto';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { todayIST } from '../delivery-orders/delivery-time';

export const round2 = (n: number) => Math.round(n * 100) / 100;

export type MobilePayment = { method: PaymentMode; amount: number };

/** The parts of a split payment that have money in them, cash first. */
export const paymentParts = (p: MobilePaymentDto): MobilePayment[] =>
  [
    { method: PaymentMode.CASH, amount: p.cash },
    { method: PaymentMode.UPI, amount: p.upi },
  ].filter((part) => part.amount > 0);

export const totalOf = (parts: MobilePayment[]) =>
  round2(parts.reduce((sum, p) => sum + p.amount, 0));

/** A delivery boy sees only what they saved; office roles see everyone's. */
export const visibleTo = (companyId: string, user: JwtPayload) => ({
  companyId,
  ...(user.role === Role.DELIVERY_BOY ? { createdById: user.sub } : {}),
});

/** Saved today, India time. */
export const sinceMidnight = () => ({
  gte: new Date(`${todayIST()}T00:00:00+05:30`),
});

/**
 * The phone may send the same thing again after a lost reply: it gets the first one back.
 * `findSaved` looks it up by the phone's id, `save` must be one transaction.
 */
export async function saveOnce<T>(
  findSaved: () => Promise<T | null>,
  save: () => Promise<T>,
): Promise<T> {
  const before = await findSaved();
  if (before) return before;

  for (let attempt = 1; ; attempt++) {
    try {
      return await save();
    } catch (e) {
      // Sent twice at once: the other one may have won
      const saved = await findSaved();
      if (saved) return saved;
      // Two saves took the same invoice or payment number: try the next one
      const numberTaken =
        e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
      if (numberTaken && attempt < 3) continue;
      throw e;
    }
  }
}
