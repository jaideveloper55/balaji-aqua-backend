import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';

/** productId -> this customer's special rate (only active, in-date rates). */
export async function customerRates(
  db: Prisma.TransactionClient | PrismaService,
  companyId: string,
  customerId: string,
  productIds: string[],
): Promise<Map<string, number>> {
  const now = new Date();
  const rows = await db.customerPricing.findMany({
    where: {
      companyId,
      customerId,
      productId: { in: productIds },
      isActive: true,
      effectiveFrom: { lte: now },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }],
    },
    orderBy: { effectiveFrom: 'desc' }, // newest rate wins
    select: { productId: true, customerPrice: true },
  });

  const map = new Map<string, number>();
  for (const r of rows)
    if (!map.has(r.productId)) map.set(r.productId, r.customerPrice);
  return map;
}
