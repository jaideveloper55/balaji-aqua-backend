import { CompanyType, Prisma } from '@prisma/client';

export async function companyGstRate(
  client: Pick<Prisma.TransactionClient, 'company'>,
  companyId: string,
  requestedRate = 18,
): Promise<number> {
  const company = await client.company.findUniqueOrThrow({
    where: { id: companyId },
    select: { type: true },
  });
  return company.type === CompanyType.WATER_PLANT ? 5 : requestedRate;
}
