import { JarEntryType, Prisma } from '@prisma/client';

/**
 * Company-wide counts. The plant is what's left: bought - broken - lost - with customers,
 * so no jar can be counted in two places.
 */
export async function jarTotals(
  db: Prisma.TransactionClient,
  companyId: string,
) {
  const [byType, customers] = await Promise.all([
    db.jarEntry.groupBy({
      by: ['type'],
      where: { companyId },
      _sum: { quantity: true },
    }),
    db.customer.aggregate({
      where: { companyId },
      _sum: { jarsHeld: true },
    }),
  ]);
  const sumOf = (type: JarEntryType) =>
    byType.find((t) => t.type === type)?._sum.quantity ?? 0;

  const damaged = sumOf(JarEntryType.DAMAGED);
  const lost = sumOf(JarEntryType.LOST);
  const owned = sumOf(JarEntryType.ADDED) - damaged - lost;
  const withCustomers = customers._sum.jarsHeld ?? 0;
  return {
    owned,
    inPlant: owned - withCustomers,
    withCustomers,
    damaged,
    lost,
  };
}
