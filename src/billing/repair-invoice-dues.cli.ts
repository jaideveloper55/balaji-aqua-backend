import { Prisma, PrismaClient } from '@prisma/client';
import { repairInvoiceDues } from './invoice-dues-repair';

/**
 * Preview (changes nothing):
 *   node dist/src/billing/repair-invoice-dues.cli.js --company "<name>" --customer CUS-007
 * Save: add --apply. Leave out --customer to check every customer.
 *
 * Checked correction, for one customer whose open bills were really paid:
 *   ... --customer CUS-007 --paid-except INV-1,INV-2   (or --paid-except none)
 * Marks every other open bill paid and resets the due to the bills kept open.
 */
async function main() {
  const args = process.argv.slice(2);
  const options: Record<string, string> = {};
  let apply = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--apply') apply = true;
    else if (
      ['--company', '--customer', '--paid-except'].includes(args[i]) &&
      args[i + 1] &&
      !args[i + 1].startsWith('--')
    ) {
      options[args[i].slice(2)] = args[++i];
    } else throw new Error(`Unknown or incomplete option: ${args[i]}`);
  }
  if (!options.company) throw new Error('--company "<name>" is required');
  const keepOpen =
    options['paid-except'] === undefined
      ? undefined
      : options['paid-except'] === 'none'
        ? []
        : options['paid-except'].split(',').map((no) => no.trim());
  if (keepOpen && !options.customer) {
    throw new Error('--paid-except needs --customer');
  }

  const prisma = new PrismaClient();
  try {
    const companies = await prisma.company.findMany({
      where: { name: { equals: options.company, mode: 'insensitive' } },
      select: { id: true },
    });
    if (companies.length !== 1) {
      const all = await prisma.company.findMany({ select: { name: true } });
      throw new Error(
        `Found ${companies.length} companies named "${options.company}". ` +
          `Available: ${all.map((c) => c.name).join(', ')}`,
      );
    }
    const company = companies[0];
    const customers = await prisma.customer.findMany({
      where: { companyId: company.id, customerCode: options.customer },
      select: { id: true, customerCode: true, name: true },
      orderBy: { customerCode: 'asc' },
    });
    if (!customers.length) throw new Error('No matching customer found');

    const count = { OK: 0, REPAIR: 0, REVIEW: 0 };
    for (const customer of customers) {
      const plan = await prisma.$transaction(
        (tx) => repairInvoiceDues(tx, customer.id, apply, keepOpen),
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          timeout: 30000,
        },
      );
      count[plan.status]++;
      if (plan.status === 'OK' && !options.customer) continue;
      console.log(
        `\n${customer.customerCode} ${customer.name}: ${plan.status}` +
          ` | due ₹${plan.customerDue} | invoices ₹${plan.invoiceDue}` +
          ` | unused receipts ₹${plan.unusedReceipts}`,
      );
      if (plan.reason) console.log(`  ${plan.reason} Not changed.`);
      for (const { invoiceNumber, before, after } of plan.changes) {
        console.log(
          `  ${invoiceNumber}: paid ₹${before.paidAmount} -> ₹${after.paidAmount},` +
            ` balance ₹${before.balanceDue} -> ₹${after.balanceDue},` +
            ` ${before.status} -> ${after.status}`,
        );
      }
      if (plan.correction) {
        console.log(
          `  Customer due: ₹${plan.customerDue} -> ₹${plan.correction.customerDue}` +
            ` (ledger correction entry of ₹${plan.correction.adjustment})`,
        );
      }
    }
    console.log(
      `\n${apply ? 'SAVED' : 'PREVIEW ONLY, nothing saved'}: ` +
        `${count.REPAIR} repaired, ${count.REVIEW} need review, ${count.OK} already fine`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
