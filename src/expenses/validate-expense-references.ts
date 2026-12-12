import { NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';

export async function validateExpenseReferences(
  prisma: PrismaService,
  companyId: string,
  {
    vendorId,
    categoryId,
  }: { vendorId?: string | null; categoryId?: string | null },
) {
  if (vendorId != null) {
    const vendor = await prisma.vendor.findFirst({
      where: { id: vendorId, companyId },
      select: { id: true },
    });
    if (!vendor)
      throw new NotFoundException('Vendor not found in this company');
  }
  if (categoryId != null) {
    const category = await prisma.expenseCategory.findFirst({
      where: { id: categoryId, companyId },
      select: { id: true },
    });
    if (!category)
      throw new NotFoundException('Expense category not found in this company');
  }
}
