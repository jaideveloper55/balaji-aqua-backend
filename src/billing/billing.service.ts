import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Cron } from '@nestjs/schedule';
import { Logger } from '@nestjs/common';
import {
  CreateInvoiceDto,
  CreatePaymentDto,
  InvoiceFilterDto,
  PaymentFilterDto,
  OutstandingFilterDto,
  DailySummaryFilterDto,
  UpdateInvoiceDto,
} from './dto/billing.dto';
import {
  Invoice,
  InvoiceStatus,
  InvoiceType,
  MovementSource,
  MovementType,
  Payment,
  PaymentMode,
  Prisma,
  ProductStatus,
} from '@prisma/client';
import { NotificationService } from 'src/notifications/notification.service';
import { companyGstRate } from './company-gst';
import { CorrectInvoiceDto } from './dto/update-invoice.dto';
import { UpdatePaymentDto } from './dto/update-payment.dto';
import { InventoryService } from 'src/inventory/Inventory.service';
import { resolveInvoiceDate } from './invoice-date';
import {
  createDatedLedgerEntry,
  getReceiptBalance,
  rebuildCustomerLedger,
  splitCombinedExtraPayments,
} from './customer-ledger';
import {
  formatBillingDate,
  resolveBillingDateRange,
} from './billing-date-range';
import { getDayClosingCustomers } from './day-closing';
import { generateEventPaymentNumber } from '../event-orders/helpers/event-number.helper';

const invoiceCustomerSelect = {
  id: true,
  customerCode: true,
  name: true,
  phone: true,
  type: true,
  gstNumber: true,
} satisfies Prisma.CustomerSelect;

interface ProcessedItem {
  productId: string;
  quantity: number;
  unitPrice: number;
  discount: number;
  taxAmount: number;
  lineTotal: number;
}

interface TotalsResult {
  processedItems: ProcessedItem[];
  subtotal: number;
  cgst: number;
  sgst: number;
  igst: number;
  totalAmount: number;
}

interface LineItemInput {
  productId: string;
  quantity: number;
  unitPrice: number;
  discount?: number;
}

export type InvoiceSeries = 'INV' | 'DEL';

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly inventoryService: InventoryService,
  ) {}

  // ─── HELPER: Generate Invoice Number ─────────────────────────────────────
  private async generateInvoiceNumber(
    client: Prisma.TransactionClient | PrismaService,
    companyId: string,
    invoiceDate = new Date(),
    series: InvoiceSeries = 'INV',
  ): Promise<string> {
    const dateStr = invoiceDate.toISOString().slice(0, 10).replace(/-/g, '');
    const prefix = `${series}-${dateStr}-`;

    const last = await client.invoice.findFirst({
      where: { companyId, invoiceNumber: { startsWith: prefix } },
      orderBy: { invoiceNumber: 'desc' },
      select: { invoiceNumber: true },
    });

    let nextSerial = 1;
    if (last?.invoiceNumber) {
      const lastSerial = parseInt(last.invoiceNumber.slice(prefix.length), 10);
      if (!isNaN(lastSerial)) nextSerial = lastSerial + 1;
    }

    return prefix + String(nextSerial).padStart(3, '0');
  }

  // ─── HELPER: Generate Payment Number ─────────────────────────────────────
  private async generatePaymentNumber(
    client: Prisma.TransactionClient | PrismaService,
    companyId: string,
    paymentDate = new Date(),
  ): Promise<string> {
    const dateStr = paymentDate.toISOString().slice(0, 10).replace(/-/g, '');
    const prefix = `PAY-${dateStr}-`;

    const last = await client.payment.findFirst({
      where: { companyId, paymentNumber: { startsWith: prefix } },
      orderBy: { paymentNumber: 'desc' },
      select: { paymentNumber: true },
    });

    let nextSerial = 1;
    if (last?.paymentNumber) {
      const lastSerial = parseInt(last.paymentNumber.slice(prefix.length), 10);
      if (!isNaN(lastSerial)) nextSerial = lastSerial + 1;
    }

    return prefix + String(nextSerial).padStart(3, '0');
  }

  // ─── STOCK ALERT HELPER ───
  private async checkAndNotifyStock(
    productId: string,
    companyId: string,
  ): Promise<void> {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, companyId },
      include: { company: { select: { name: true } } },
    });

    if (!product) return;

    if (product.stock === 0) {
      void this.notifications
        .notifyOutOfStock({
          companyName: product.company.name,
          productName: product.name,
          sku: product.sku,
          unit: product.unit,
        })
        .catch((err) => {
          this.logger.error(
            `Failed to send out-of-stock notification for ${product.sku}`,
            err,
          );
        });
    } else if (product.minStock > 0 && product.stock <= product.minStock) {
      void this.notifications
        .notifyLowStock({
          companyName: product.company.name,
          productName: product.name,
          sku: product.sku,
          stock: product.stock,
          minStock: product.minStock,
          unit: product.unit,
        })
        .catch((err) => {
          this.logger.error(
            `Failed to send low-stock notification for ${product.sku}`,
            err,
          );
        });
    }
  }

  // ─── HELPER: Calculate Totals ─────────────────────────────────────────────
  private calculateTotals(
    items: LineItemInput[],
    gstEnabled: boolean,
    gstRate: number,
  ): TotalsResult {
    let subtotal = 0;

    const processedItems: ProcessedItem[] = items.map((item) => {
      const lineBase = item.quantity * item.unitPrice;
      const discount = item.discount || 0;
      const lineAfterDiscount = lineBase - discount;
      const lineTax = gstEnabled ? (lineAfterDiscount * gstRate) / 100 : 0;
      const lineTotal = lineAfterDiscount + lineTax;

      subtotal += lineAfterDiscount;

      return {
        productId: item.productId,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        discount,
        taxAmount: parseFloat(lineTax.toFixed(2)),
        lineTotal: parseFloat(lineTotal.toFixed(2)),
      };
    });

    // Drop floating-point noise so the bill rounds the same way as the cart.
    subtotal = Number(subtotal.toFixed(6));
    const totalTax = gstEnabled ? (subtotal * gstRate) / 100 : 0;
    const cgst = gstEnabled ? totalTax / 2 : 0;
    const sgst = gstEnabled ? totalTax / 2 : 0;
    const totalAmount = subtotal + totalTax;

    return {
      processedItems,
      subtotal: parseFloat(subtotal.toFixed(2)),
      cgst: parseFloat(cgst.toFixed(2)),
      sgst: parseFloat(sgst.toFixed(2)),
      igst: 0,
      totalAmount: parseFloat(totalAmount.toFixed(2)),
    };
  }

  private resolveDateRange(input: {
    date?: string;
    dateFrom?: string;
    dateTo?: string;
  }): { start: Date; end: Date; isRange: boolean } {
    return resolveBillingDateRange(input);
  }

  private async getLedgerBalances(
    companyId: string,
    customerIds: string[],
    cutoff: Date,
    strict: boolean,
  ): Promise<Map<string, number>> {
    if (customerIds.length === 0) return new Map();

    const rows = strict
      ? await this.prisma.$queryRaw<
          Array<{ customerId: string; balance: number }>
        >`
          SELECT DISTINCT ON (cl."customerId") cl."customerId", cl.balance
          FROM customer_ledger cl
          WHERE cl."companyId" = ${companyId}
            AND cl."customerId" = ANY(${customerIds}::text[])
            AND cl."entryDate" < ${cutoff}
          ORDER BY cl."customerId", cl."entryDate" DESC, cl."createdAt" DESC
        `
      : await this.prisma.$queryRaw<
          Array<{ customerId: string; balance: number }>
        >`
          SELECT DISTINCT ON (cl."customerId") cl."customerId", cl.balance
          FROM customer_ledger cl
          WHERE cl."companyId" = ${companyId}
            AND cl."customerId" = ANY(${customerIds}::text[])
            AND cl."entryDate" <= ${cutoff}
          ORDER BY cl."customerId", cl."entryDate" DESC, cl."createdAt" DESC
        `;

    const map = new Map<string, number>();
    for (const row of rows) map.set(row.customerId, Number(row.balance));
    return map;
  }

  // CREATE INVOICE

  async createInvoice(
    dto: CreateInvoiceDto,
    companyId: string,
    userId: string,
    externalTx?: Prisma.TransactionClient,
    // Set by the server only: delivery bills get their own DEL- numbers
    series: InvoiceSeries = 'INV',
  ) {
    const invoiceDate = resolveInvoiceDate(dto.invoiceDate);
    const client = externalTx ?? this.prisma;

    if (dto.invoiceType === InvoiceType.WALK_IN && !dto.walkInName) {
      throw new BadRequestException('Walk-in customer name is required');
    }

    if (dto.invoiceType === InvoiceType.SALE && !dto.customerId) {
      throw new BadRequestException('Customer ID is required for regular sale');
    }

    if (dto.customerId) {
      const customer = await client.customer.findFirst({
        where: { id: dto.customerId, companyId },
      });

      if (!customer) {
        throw new NotFoundException('Customer not found');
      }
    }

    const productIds = dto.items.map((i) => i.productId);
    const products = await client.product.findMany({
      where: { id: { in: productIds }, companyId, status: 'ACTIVE' },
    });

    if (products.length !== productIds.length) {
      throw new BadRequestException(
        'One or more products not found or inactive',
      );
    }

    const productMap = new Map(products.map((p) => [p.id, p]));

    const gstRate = dto.gstEnabled
      ? await companyGstRate(client, companyId, dto.gstRate)
      : 0;

    const { processedItems, subtotal, cgst, sgst, igst, totalAmount } =
      this.calculateTotals(dto.items, dto.gstEnabled ?? false, gstRate);

    const runInTx = async (tx: Prisma.TransactionClient) => {
      const invoiceNumber = await this.generateInvoiceNumber(
        tx,
        companyId,
        invoiceDate,
        series,
      );

      for (const item of processedItems) {
        const product = productMap.get(item.productId)!;
        const available = Math.max(0, product.stock - product.reserved);
        if (available < item.quantity) {
          throw new BadRequestException(
            `Insufficient stock for "${product.name}". Available: ${available}, requested: ${item.quantity}`,
          );
        }
      }

      const newInvoice = await tx.invoice.create({
        data: {
          invoiceNumber,
          invoiceDate,
          companyId,
          createdById: userId,
          customerId: dto.customerId ?? null,
          walkInName: dto.walkInName ?? null,
          walkInPhone: dto.walkInPhone ?? null,
          invoiceType: dto.invoiceType,
          gstEnabled: dto.gstEnabled ?? false,
          gstRate,
          notes: dto.notes,
          dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
          subtotal,
          cgst,
          sgst,
          igst,
          totalAmount,
          balanceDue: totalAmount,
          paidAmount: 0,
          status: InvoiceStatus.CONFIRMED,

          items: {
            create: processedItems.map((item) => {
              const product = productMap.get(item.productId)!;
              return {
                productId: item.productId,
                productName: product.name,
                sku: product.sku,
                unit: product.unit,
                quantity: item.quantity,
                unitPrice: item.unitPrice,
                discount: item.discount,
                taxAmount: item.taxAmount,
                lineTotal: item.lineTotal,
                companyId,
              };
            }),
          },
        },
        include: {
          items: { include: { product: true } },
          customer: {
            select: {
              ...invoiceCustomerSelect,
              outstandingBalance: true,
            },
          },
        },
      });

      if (dto.customerId) {
        await tx.customer.update({
          where: { id: dto.customerId },
          data: { outstandingBalance: { increment: totalAmount } },
        });

        const updatedForLedger = await tx.customer.findUnique({
          where: { id: dto.customerId },
          select: { outstandingBalance: true },
        });

        await createDatedLedgerEntry(
          tx,
          {
            customerId: dto.customerId,
            companyId,
            entryType: 'INVOICE',
            referenceNo: invoiceNumber,
            description: `Invoice ${invoiceNumber}`,
            debitAmount: totalAmount,
            creditAmount: 0,
            cgst,
            sgst,
            igst,
            entryDate: invoiceDate,
          },
          updatedForLedger!.outstandingBalance,
        );
      }

      // ─── STOCK: finished goods ───

      for (const item of processedItems) {
        const p = productMap.get(item.productId)!;
        const newStock = p.stock - item.quantity;

        const [updated] = await tx.product.updateManyAndReturn({
          where: {
            id: item.productId,
            companyId,
            status: ProductStatus.ACTIVE,
            stock: p.stock,
            reserved: p.reserved,
          },
          data: {
            stock: newStock,

            status:
              newStock === 0
                ? ProductStatus.OUT_OF_STOCK
                : ProductStatus.ACTIVE,
          },
          select: { id: true, name: true, sku: true, unit: true, stock: true },
        });
        if (!updated) {
          throw new BadRequestException(
            `Stock changed for "${p.name}". Refresh and retry.`,
          );
        }

        await tx.stockMovement.create({
          data: {
            productId: updated.id,
            productName: updated.name,
            sku: updated.sku,
            unit: updated.unit,
            type: MovementType.STOCK_OUT,
            source: MovementSource.SALE,
            quantity: -item.quantity,
            balanceAfter: updated.stock,
            referenceId: invoiceNumber,
            remarks: `Sold via ${invoiceNumber}`,
            createdById: userId,
            companyId,
          },
        });
      }

      // ─── STOCK: raw materials (BOM) ───

      return newInvoice;
    };

    const invoice = externalTx
      ? await runInTx(externalTx)
      : await this.prisma.$transaction(runInTx);

    // External transaction callers notify after their transaction commits.
    if (!externalTx) {
      this.notifyInvoiceStock(
        processedItems.map((item) => item.productId),
        companyId,
      );
    }

    return invoice;
  }

  notifyInvoiceStock(productIds: string[], companyId: string): void {
    for (const productId of productIds) {
      void this.checkAndNotifyStock(productId, companyId).catch((error) => {
        this.logger.error(`Failed to check stock for ${productId}`, error);
      });
    }
  }

  // LIST INVOICES

  async findAllInvoices(filters: InvoiceFilterDto, companyId: string) {
    const page = filters.page ?? 1;
    const limit = filters.limit ?? 20;
    const skip = (page - 1) * limit;
    const now = new Date();

    const where: Prisma.InvoiceWhereInput = { companyId };

    if (filters.status === 'OVERDUE') {
      where.AND = [
        { balanceDue: { gt: 0 } },
        { dueDate: { lt: now } },
        { status: { in: [InvoiceStatus.CONFIRMED, InvoiceStatus.PARTIAL] } },
      ];
    } else if (filters.status === 'UNPAID') {
      where.balanceDue = { gt: 0 };
      where.status = { in: [InvoiceStatus.CONFIRMED, InvoiceStatus.PARTIAL] };
    } else if (filters.status) {
      where.status = filters.status as InvoiceStatus;
    }

    if (filters.customerId) {
      where.customerId = filters.customerId;
    }

    if (filters.source === 'DELIVERY') {
      where.deliveryOrder = { isNot: null };
    } else if (filters.source === 'COUNTER') {
      where.deliveryOrder = { is: null };
    }

    if (filters.dateFrom || filters.dateTo) {
      where.invoiceDate = {};
      if (filters.dateFrom) {
        where.invoiceDate = {
          ...(where.invoiceDate as object),
          gte: new Date(filters.dateFrom),
        };
      }
      if (filters.dateTo) {
        const endDate = new Date(filters.dateTo);
        endDate.setHours(23, 59, 59, 999);
        where.invoiceDate = {
          ...(where.invoiceDate as object),
          lte: endDate,
        };
      }
    }

    if (filters.search) {
      where.OR = [
        { invoiceNumber: { contains: filters.search, mode: 'insensitive' } },
        {
          customer: { name: { contains: filters.search, mode: 'insensitive' } },
        },
        { walkInName: { contains: filters.search, mode: 'insensitive' } },
      ];
    }

    const statsWhere: Prisma.InvoiceWhereInput = { companyId };
    if (filters.customerId) statsWhere.customerId = filters.customerId;
    if (where.invoiceDate) statsWhere.invoiceDate = where.invoiceDate;
    if (where.OR) statsWhere.OR = where.OR;
    if (where.deliveryOrder) statsWhere.deliveryOrder = where.deliveryOrder;

    const [
      total,
      invoices,
      paidCount,
      pendingCount,
      partialCount,
      overdueCount,
      totalsSum,
      totalAllCount,
    ] = await Promise.all([
      this.prisma.invoice.count({ where }),

      this.prisma.invoice.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: { select: invoiceCustomerSelect },
          eventOrder: { select: { eventNumber: true, eventName: true } },
          deliveryOrder: { select: { orderNo: true } },
          items: {
            include: { product: { select: { name: true, sku: true } } },
          },
          payments: {
            orderBy: { paymentDate: 'desc' },
            select: { paymentMode: true },
          },
          _count: { select: { payments: true } },
        },
      }),
      this.prisma.invoice.count({
        where: { ...statsWhere, status: InvoiceStatus.PAID },
      }),
      this.prisma.invoice.count({
        where: { ...statsWhere, status: InvoiceStatus.CONFIRMED },
      }),
      this.prisma.invoice.count({
        where: { ...statsWhere, status: InvoiceStatus.PARTIAL },
      }),
      this.prisma.invoice.count({
        where: {
          ...statsWhere,
          balanceDue: { gt: 0 },
          dueDate: { lt: now },
          status: { in: [InvoiceStatus.CONFIRMED, InvoiceStatus.PARTIAL] },
        },
      }),
      this.prisma.invoice.aggregate({
        where: { ...statsWhere, status: { not: InvoiceStatus.CANCELLED } },
        _sum: { totalAmount: true, balanceDue: true, paidAmount: true },
      }),
      this.prisma.invoice.count({
        where: { ...statsWhere, status: { not: InvoiceStatus.CANCELLED } },
      }),
    ]);

    return {
      data: invoices,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      stats: {
        paid: paidCount,
        pending: pendingCount,
        partial: partialCount,
        overdue: overdueCount,
        totalAll: totalAllCount,
        totalBilled: totalsSum._sum.totalAmount ?? 0,
        totalCollected: totalsSum._sum.paidAmount ?? 0,
        totalPending: totalsSum._sum.balanceDue ?? 0,
      },
    };
  }

  async updateInvoice(id: string, dto: UpdateInvoiceDto, companyId: string) {
    const invoice = await this.findInvoiceById(id, companyId);

    if (invoice.status === InvoiceStatus.CANCELLED) {
      throw new BadRequestException('Cannot update a cancelled invoice');
    }

    return this.prisma.invoice.update({
      where: { id },
      data: {
        notes: dto.notes ?? invoice.notes,
        dueDate: dto.dueDate ? new Date(dto.dueDate) : invoice.dueDate,
      },
    });
  }

  //  GET SINGLE INVOICE

  async findInvoiceById(id: string, companyId: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, companyId },
      include: {
        customer: true,
        items: {
          include: {
            product: {
              select: { id: true, name: true, sku: true, unit: true },
            },
          },
        },
        payments: { orderBy: { paymentDate: 'desc' } },
        createdBy: { select: { id: true, firstName: true, lastName: true } },
      },
    });

    if (!invoice) throw new NotFoundException('Invoice not found');

    const customerBalance =
      invoice.status === InvoiceStatus.CANCELLED
        ? null
        : await getReceiptBalance(this.prisma, invoice);

    return { ...invoice, customerBalance };
  }

  // 4. CANCEL INVOICE

  async cancelInvoice(id: string, companyId: string, userId: string) {
    const invoiceNumber = await this.prisma.$transaction(async (tx) => {
      // Lock first, then check: a second cancel waits here and sees CANCELLED,
      // so stock and dues are never restored twice.
      const invoice = await this.lockInvoice(tx, id, companyId);

      if (invoice.eventOrderId) {
        throw new BadRequestException(
          'This invoice belongs to an event order. Cancel it from Event Orders.',
        );
      }
      if (invoice.status === InvoiceStatus.CANCELLED) {
        throw new BadRequestException('Invoice already cancelled');
      }
      if (invoice.status === InvoiceStatus.PAID) {
        throw new BadRequestException('Cannot cancel a paid invoice');
      }

      await tx.invoice.update({
        where: { id },
        data: { status: InvoiceStatus.CANCELLED, balanceDue: 0 },
      });
      await this.undoJars(tx, id, invoice.customerId);

      if (invoice.customerId) {
        await tx.customer.update({
          where: { id: invoice.customerId },
          data: { outstandingBalance: { decrement: invoice.balanceDue } },
        });

        const updatedForLedger = await tx.customer.findUnique({
          where: { id: invoice.customerId },
          select: { outstandingBalance: true },
        });

        await tx.customerLedger.create({
          data: {
            customerId: invoice.customerId,
            companyId,
            entryType: 'CREDIT_NOTE',
            referenceNo: invoice.invoiceNumber,
            description: `Cancellation of ${invoice.invoiceNumber}`,
            debitAmount: 0,
            creditAmount: invoice.balanceDue,
            balance: updatedForLedger!.outstandingBalance,
            entryDate: new Date(),
          },
        });
      }
      const items = await tx.invoiceItem.findMany({ where: { invoiceId: id } });

      // Only the finished good's own stock is restored here — raw
      // materials are no longer touched at sale time, so there's
      // nothing to reverse on that side when a sale is cancelled.
      for (const item of items) {
        const current = await tx.product.findUniqueOrThrow({
          where: { id: item.productId },
          select: { stock: true, status: true },
        });
        const restored = current.stock + item.quantity;

        await tx.product.update({
          where: { id: item.productId },
          data: {
            stock: restored,
            status:
              current.status === ProductStatus.INACTIVE ||
              current.status === ProductStatus.ARCHIVED
                ? current.status
                : restored === 0
                  ? ProductStatus.OUT_OF_STOCK
                  : ProductStatus.ACTIVE,
          },
        });

        await tx.stockMovement.create({
          data: {
            companyId,
            productId: item.productId,
            productName: item.productName,
            sku: item.sku,
            unit: item.unit,
            type: MovementType.STOCK_IN,
            source: MovementSource.CUSTOMER_RETURN,
            quantity: item.quantity,
            balanceAfter: restored,
            referenceId: invoice.invoiceNumber,
            remarks: `Stock restored from cancelled invoice ${invoice.invoiceNumber}`,
            createdById: userId,
          },
        });
      }
      return invoice.invoiceNumber;
    });

    return {
      message: `Invoice ${invoiceNumber} cancelled successfully`,
    };
  }

  /** Lock an invoice row, then read it, so the values cannot be stale. */
  private async lockInvoice(
    tx: Prisma.TransactionClient,
    id: string,
    companyId: string,
  ): Promise<Invoice> {
    await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${id} AND "companyId" = ${companyId} FOR UPDATE`;
    const invoice = await tx.invoice.findFirst({ where: { id, companyId } });
    if (!invoice) throw new NotFoundException('Invoice not found');
    return invoice;
  }

  // RECORD PAYMENT

  async createPayment(
    dto: CreatePaymentDto,
    companyId: string,
    userId: string,
  ) {
    if (!dto.customerId && !dto.invoiceId) {
      throw new BadRequestException(
        'A customer or invoice is required to record a payment',
      );
    }

    if (!Number.isFinite(dto.amount) || dto.amount <= 0) {
      throw new BadRequestException('Payment amount must be greater than zero');
    }

    // Two receipts saved together can pick the same number; the unique index
    // rejects the second, so take the next number and try again.
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.savePayment(dto, companyId, userId);
      } catch (error) {
        const numberTaken =
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002';
        if (!numberTaken || attempt >= 3) throw error;
      }
    }
  }

  private async savePayment(
    dto: CreatePaymentDto,
    companyId: string,
    userId: string,
  ) {
    const { paymentNumber } = await this.prisma.$transaction((tx) =>
      this.recordPayment(tx, dto, companyId, userId),
    );

    return {
      message: 'Payment recorded successfully',
      paymentNumber,
    };
  }

  /** The payment itself, inside the caller's transaction. */
  async recordPayment(
    tx: Prisma.TransactionClient,
    dto: CreatePaymentDto,
    companyId: string,
    userId: string,
  ): Promise<{ id: string; paymentNumber: string }> {
    const paymentDate = dto.paymentDate
      ? new Date(dto.paymentDate)
      : new Date();

    // Every check below runs on locked rows, so a second payment sent at the
    // same moment waits and then sees what the first one already paid.
    const { invoice, customer } = await this.lockPaymentTarget(
      tx,
      dto,
      companyId,
    );
    const customerId = dto.customerId ?? invoice?.customerId ?? null;

    const paymentNumber = await this.generatePaymentNumber(
      tx,
      companyId,
      paymentDate,
    );

    const payment = await tx.payment.create({
      data: {
        paymentNumber,
        customerId,
        invoiceId: invoice?.id ?? null,
        companyId,
        createdById: userId,
        amount: dto.amount,
        paymentMode: dto.paymentMode,
        referenceId: dto.referenceId ?? null,
        notes: dto.notes ?? null,
        paymentDate,
      },
    });

    if (invoice) {
      const newPaid = Number((invoice.paidAmount + dto.amount).toFixed(2));
      const newBalance = Math.max(
        0,
        Number((invoice.totalAmount - newPaid).toFixed(2)),
      );

      await tx.invoice.update({
        where: { id: invoice.id },
        data: {
          paidAmount: newPaid,
          balanceDue: newBalance,
          status:
            newBalance <= 0.01 ? InvoiceStatus.PAID : InvoiceStatus.PARTIAL,
        },
      });

      if (invoice.eventOrderId) {
        await this.recordEventReceipt(
          tx,
          invoice.eventOrderId,
          payment,
          newPaid,
        );
      }
    } else if (customer) {
      // Apply an account payment to the customer's oldest outstanding invoices.
      let remaining = dto.amount;

      const openInvoices = await tx.invoice.findMany({
        where: {
          companyId,
          customerId: customer.id,
          status: {
            in: [InvoiceStatus.CONFIRMED, InvoiceStatus.PARTIAL],
          },
          balanceDue: { gt: 0 },
        },
        orderBy: { invoiceDate: 'asc' },
      });

      for (const inv of openInvoices) {
        if (remaining <= 0.01) break;

        const apply = Math.min(remaining, inv.balanceDue);
        const newPaid = Number((inv.paidAmount + apply).toFixed(2));
        const newBalance = Math.max(
          0,
          Number((inv.totalAmount - newPaid).toFixed(2)),
        );

        await tx.invoice.update({
          where: { id: inv.id },
          data: {
            paidAmount: newPaid,
            balanceDue: newBalance,
            status:
              newBalance <= 0.01 ? InvoiceStatus.PAID : InvoiceStatus.PARTIAL,
          },
        });
        if (inv.eventOrderId) {
          await this.syncEventPaid(tx, companyId, inv.eventOrderId, newPaid);
        }

        remaining = Number((remaining - apply).toFixed(2));
      }
    }

    // Only registered customers have an outstanding balance and ledger.
    if (customerId) {
      const updatedCustomer = await tx.customer.update({
        where: { id: customerId },
        data: {
          outstandingBalance: { decrement: dto.amount },
        },
        select: { outstandingBalance: true },
      });

      await createDatedLedgerEntry(
        tx,
        {
          customerId,
          companyId,
          entryType: 'PAYMENT',
          paymentMode: dto.paymentMode,
          referenceNo: paymentNumber,
          description: invoice
            ? `Payment against ${invoice.invoiceNumber}`
            : 'Payment against outstanding balance',
          debitAmount: 0,
          creditAmount: dto.amount,
          entryDate: paymentDate,
        },
        updatedCustomer.outstandingBalance,
      );
    }

    return { id: payment.id, paymentNumber };
  }

  /** Lock and validate what a new payment pays: one invoice, or an account. */
  private async lockPaymentTarget(
    tx: Prisma.TransactionClient,
    dto: CreatePaymentDto,
    companyId: string,
  ) {
    // Same lock order as the event module: event, then invoice, then customer.
    if (dto.invoiceId) {
      await tx.$queryRaw`
        SELECT e.id FROM event_orders e JOIN invoices i ON i."eventOrderId" = e.id
        WHERE i.id = ${dto.invoiceId} AND i."companyId" = ${companyId}
        FOR UPDATE OF e`;
      const invoice = await this.lockInvoice(tx, dto.invoiceId, companyId);

      if (dto.customerId) {
        const customer = await tx.customer.findFirst({
          where: { id: dto.customerId, companyId },
          select: { id: true },
        });
        if (!customer) throw new NotFoundException('Customer not found');
        if (invoice.customerId && invoice.customerId !== dto.customerId) {
          throw new BadRequestException(
            'Invoice does not belong to the selected customer',
          );
        }
      }
      if (invoice.status === InvoiceStatus.PAID) {
        throw new BadRequestException('Invoice is already fully paid');
      }
      if (invoice.status === InvoiceStatus.CANCELLED) {
        throw new BadRequestException('Cannot pay a cancelled invoice');
      }
      if (dto.amount > invoice.balanceDue + 0.01) {
        throw new BadRequestException(
          `Payment amount (₹${dto.amount}) exceeds balance due (₹${invoice.balanceDue})`,
        );
      }
      return { invoice, customer: null };
    }

    await this.lockOpenInvoices(tx, companyId, dto.customerId!);
    await tx.$queryRaw`SELECT id FROM customers WHERE id = ${dto.customerId} AND "companyId" = ${companyId} FOR UPDATE`;
    const customer = await tx.customer.findFirst({
      where: { id: dto.customerId, companyId },
    });
    if (!customer) throw new NotFoundException('Customer not found');
    if (dto.amount > customer.outstandingBalance + 0.01) {
      throw new BadRequestException(
        `Payment (₹${dto.amount}) exceeds customer outstanding (₹${customer.outstandingBalance})`,
      );
    }
    return { invoice: null, customer };
  }

  /** A cancelled mobile bill also takes back the jars it moved. */
  private async undoJars(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    customerId: string | null,
  ) {
    const bill = await tx.mobileBill.findUnique({ where: { invoiceId } });
    if (!bill || !customerId) return;
    await tx.jarEntry.deleteMany({ where: { invoiceId } });
    const change = bill.jarsReturned - bill.jarsGiven;
    if (change === 0) return;
    await tx.$executeRaw`
      UPDATE customers
      SET "jarsHeld" = GREATEST(0, "jarsHeld" + ${change}), "updatedAt" = NOW()
      WHERE id = ${customerId}`;
  }

  /** Lock a customer's unpaid bills (and their events) before the customer. */
  async lockOpenInvoices(
    tx: Prisma.TransactionClient,
    companyId: string,
    customerId: string,
  ) {
    await tx.$queryRaw`
      SELECT e.id FROM event_orders e JOIN invoices i ON i."eventOrderId" = e.id
      WHERE i."customerId" = ${customerId} AND i."companyId" = ${companyId}
        AND i."balanceDue" > 0
      ORDER BY e.id FOR UPDATE OF e`;
    await tx.$queryRaw`
      SELECT id FROM invoices
      WHERE "customerId" = ${customerId} AND "companyId" = ${companyId} AND "balanceDue" > 0
      ORDER BY id FOR UPDATE`;
  }

  /** A receipt taken in Billing for an event's bill also shows in Events. */
  async recordEventReceipt(
    tx: Prisma.TransactionClient,
    eventOrderId: string,
    payment: Payment,
    invoicePaidAmount: number,
  ) {
    await tx.eventOrderPayment.create({
      data: {
        paymentNumber: await generateEventPaymentNumber(tx, payment.companyId),
        eventOrderId,
        amount: payment.amount,
        paymentMode: payment.paymentMode,
        referenceId: payment.referenceId,
        notes:
          payment.notes ?? `Received in Billing (${payment.paymentNumber})`,
        paymentDate: payment.paymentDate,
        companyId: payment.companyId,
        createdById: payment.createdById,
        // Payment edits find this row by its matching creation time.
        createdAt: payment.createdAt,
      },
    });
    await this.syncEventPaid(
      tx,
      payment.companyId,
      eventOrderId,
      invoicePaidAmount,
    );
  }

  /** The event's paid amount always follows its invoice. */
  private async syncEventPaid(
    tx: Prisma.TransactionClient,
    companyId: string,
    eventOrderId: string,
    paidAmount: number,
  ) {
    const event = await tx.eventOrder.findFirstOrThrow({
      where: { id: eventOrderId, companyId },
      select: { totalAmount: true },
    });
    const balanceDue = Number((event.totalAmount - paidAmount).toFixed(2));
    await tx.eventOrder.update({
      where: { id: eventOrderId },
      data: {
        advancePaid: paidAmount,
        balanceDue,
        paymentStatus:
          balanceDue <= 0.01 ? 'PAID' : paidAmount > 0 ? 'PARTIAL' : 'UNPAID',
      },
    });
  }

  updatePayment(id: string, dto: UpdatePaymentDto, companyId: string) {
    return this.mutatePayment(id, companyId, dto);
  }

  async deletePayment(id: string, companyId: string, userId: string) {
    const payment = await this.prisma.payment.findFirst({
      where: { id, companyId },
      select: { invoiceId: true },
    });
    if (!payment) throw new NotFoundException('Payment not found');
    if (payment.invoiceId) {
      // The Payments delete action removes the entire linked sale, including
      // its other receipts. Reuse the invoice transaction so stock, ledger and
      // customer balances follow exactly the same deletion rules in both tabs.
      const result = await this.deleteInvoice(
        payment.invoiceId,
        companyId,
        userId,
      );
      return {
        ...result,
        message: 'Payment and linked invoice deleted successfully',
        paymentId: id,
        invoiceId: payment.invoiceId,
      };
    }
    return this.mutatePayment(id, companyId, null);
  }

  private async mutatePayment(
    id: string,
    companyId: string,
    dto: UpdatePaymentDto | null,
  ) {
    // Concurrent corrections must not overwrite each other's financial totals.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.prisma.$transaction(
          async (tx) => {
            const payment = await tx.payment.findFirst({
              where: { id, companyId },
              include: { invoice: true },
            });
            if (!payment) throw new NotFoundException('Payment not found');
            const invoice = payment.invoice;
            if (invoice?.status === InvoiceStatus.CANCELLED) {
              throw new BadRequestException(
                'Cannot change payments on a cancelled invoice',
              );
            }
            if (invoice?.eventOrderId) {
              // Same lock order as event edits (event, then invoice) so the
              // two paths cannot deadlock on each other's rows.
              await tx.$queryRaw`SELECT id FROM event_orders WHERE id = ${invoice.eventOrderId} AND "companyId" = ${companyId} FOR UPDATE`;
            }

            const amount = dto ? (dto.amount ?? payment.amount) : 0;
            const paymentMode = dto?.paymentMode ?? payment.paymentMode;
            if (dto && (!Number.isFinite(amount) || amount <= 0)) {
              throw new BadRequestException(
                'Payment amount must be greater than zero',
              );
            }
            if (dto && paymentMode === PaymentMode.CREDIT) {
              throw new BadRequestException(
                'A received payment cannot use CREDIT mode',
              );
            }
            const delta = Number((amount - payment.amount).toFixed(2));
            const paymentDate =
              dto?.paymentDate === undefined
                ? payment.paymentDate
                : new Date(dto.paymentDate);
            if (Number.isNaN(paymentDate.getTime())) {
              throw new BadRequestException('Invalid payment date');
            }
            const data = {
              amount,
              paymentMode,
              paymentDate,
              referenceId:
                dto?.referenceId === undefined
                  ? payment.referenceId
                  : dto.referenceId,
              notes: dto?.notes === undefined ? payment.notes : dto.notes,
            };
            const customerId = payment.customerId ?? invoice?.customerId;
            if (customerId) {
              await splitCombinedExtraPayments(tx, companyId, customerId);
            }
            let invoiceDelta = 0;
            let correctedInvoice: Invoice | undefined;

            if (dto?.adjustInvoiceTotal) {
              if (!invoice || invoice.eventOrderId) {
                throw new BadRequestException(
                  'Invoice total correction requires a regular sale invoice',
                );
              }
              const receiptCount = await tx.payment.count({
                where: { companyId, invoiceId: invoice.id },
              });
              if (
                receiptCount !== 1 ||
                Math.abs(invoice.paidAmount - payment.amount) > 0.001
              ) {
                throw new BadRequestException(
                  'Invoice total correction requires one receipt and no on-account allocations',
                );
              }
              if (dto.amount === undefined) {
                throw new BadRequestException(
                  'Amount is required when correcting the invoice total',
                );
              }
              const totals = await this.correctInvoiceLineAmounts(
                tx,
                invoice,
                amount,
              );
              invoiceDelta = Number((amount - invoice.totalAmount).toFixed(2));
              correctedInvoice = await tx.invoice.update({
                where: { id: invoice.id },
                data: {
                  ...totals,
                  paidAmount: amount,
                  balanceDue: 0,
                  status: InvoiceStatus.PAID,
                },
              });
              if (customerId) {
                await tx.customerLedger.updateMany({
                  where: {
                    companyId,
                    customerId,
                    entryType: 'INVOICE',
                    referenceNo: invoice.invoiceNumber,
                  },
                  data: {
                    debitAmount: amount,
                    cgst: totals.cgst,
                    sgst: totals.sgst,
                    igst: totals.igst,
                  },
                });
              }
            }

            if (invoice && !dto?.adjustInvoiceTotal && delta !== 0) {
              const paidAmount = Number(
                (invoice.paidAmount + delta).toFixed(2),
              );
              if (paidAmount < 0 || paidAmount > invoice.totalAmount + 0.01) {
                throw new BadRequestException(
                  'Payment exceeds the invoice balance',
                );
              }
              await this.setInvoicePaidAmount(tx, invoice, paidAmount);
            } else if (!invoice && customerId && delta !== 0) {
              await this.adjustAccountPayment(tx, companyId, customerId, delta);
            }

            if (invoice?.eventOrderId) {
              const event = await tx.eventOrder.findFirst({
                where: { id: invoice.eventOrderId, companyId },
              });
              if (!event || event.status === 'CANCELLED') {
                throw new BadRequestException(
                  'Cannot change payments on a cancelled or missing event',
                );
              }
              // Legacy mirrors have no shared foreign key. Match only a unique
              // receipt from the same transaction; ambiguity must never delete one.
              const mirrors = await tx.eventOrderPayment.findMany({
                where: {
                  companyId,
                  eventOrderId: event.id,
                  amount: payment.amount,
                  paymentMode: payment.paymentMode,
                  referenceId: payment.referenceId,
                  createdById: payment.createdById,
                  // PostgreSQL's now() is identical for inserts in one transaction.
                  createdAt: payment.createdAt,
                },
              });
              if (mirrors.length !== 1) {
                throw new BadRequestException(
                  'Cannot uniquely link the event payment; reconcile these receipts before changing this payment',
                );
              }
              if (mirrors.length === 1) {
                if (dto) {
                  await tx.eventOrderPayment.update({
                    where: { id: mirrors[0].id },
                    data,
                  });
                } else {
                  await tx.eventOrderPayment.delete({
                    where: { id: mirrors[0].id },
                  });
                }
              }
              if (delta !== 0) {
                const advancePaid = Number(
                  (event.advancePaid + delta).toFixed(2),
                );
                const balanceDue = Number(
                  (event.totalAmount - advancePaid).toFixed(2),
                );
                if (advancePaid < 0 || balanceDue < -0.01) {
                  throw new BadRequestException(
                    'Payment exceeds the event balance',
                  );
                }
                await tx.eventOrder.update({
                  where: { id: event.id },
                  data: {
                    advancePaid,
                    balanceDue: Math.max(0, balanceDue),
                    paymentStatus:
                      advancePaid <= 0
                        ? 'UNPAID'
                        : balanceDue <= 0.01
                          ? 'PAID'
                          : 'PARTIAL',
                  },
                });
              }
            }

            if (customerId) {
              const customer = await tx.customer.findFirst({
                where: { id: customerId, companyId },
              });
              if (!customer) throw new NotFoundException('Customer not found');
              if (!invoice && delta > customer.outstandingBalance + 0.01) {
                throw new BadRequestException(
                  'Payment exceeds customer outstanding',
                );
              }
              const updatedCustomer = await tx.customer.update({
                where: { id: customerId },
                data: {
                  outstandingBalance: {
                    decrement: Number((delta - invoiceDelta).toFixed(2)),
                  },
                },
              });
              const where = {
                companyId,
                customerId,
                entryType: 'PAYMENT' as const,
                referenceNo: payment.paymentNumber,
              };
              if (dto) {
                await tx.customerLedger.updateMany({
                  where,
                  data: {
                    creditAmount: amount,
                    paymentMode,
                    entryDate: paymentDate,
                  },
                });
              } else {
                await tx.customerLedger.deleteMany({ where });
              }
              // Rebuild running balances, preserving any opening dues that have
              // no ledger row. This also handles moving a receipt to another date.
              await rebuildCustomerLedger(
                tx,
                companyId,
                customerId,
                updatedCustomer.outstandingBalance,
              );
            }

            if (!dto) {
              await tx.payment.delete({ where: { id } });
              return {
                success: true,
                message: 'Payment deleted successfully',
                paymentId: id,
              };
            }
            const updated = await tx.payment.update({ where: { id }, data });
            return {
              success: true,
              message: 'Payment updated successfully',
              payment: updated,
              ...(correctedInvoice ? { invoice: correctedInvoice } : {}),
            };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2034' &&
          attempt < 2
        )
          continue;
        throw error;
      }
    }
  }

  private async correctInvoiceLineAmounts(
    tx: Prisma.TransactionClient,
    invoice: Invoice,
    totalAmount: number,
  ) {
    const items = await tx.invoiceItem.findMany({
      where: { invoiceId: invoice.id, companyId: invoice.companyId },
      orderBy: { id: 'asc' },
    });
    const originalTotal = items.reduce((sum, item) => sum + item.lineTotal, 0);
    if (
      !items.length ||
      originalTotal <= 0 ||
      items.some((item) => item.quantity <= 0 || item.lineTotal < 0)
    ) {
      throw new BadRequestException(
        'Invoice items cannot be proportionally corrected; edit the invoice items instead',
      );
    }
    const round = (value: number) => Number(value.toFixed(2));
    const taxRate = invoice.gstEnabled ? invoice.gstRate : 0;
    let allocatedCents = 0;
    let totalTax = 0;
    const targetCents = Math.round(totalAmount * 100);
    let cumulativeWeight = 0;
    for (const item of items) {
      // Cumulative cent allocation keeps even tiny corrections exact and
      // prevents a rounding remainder from making the final line negative.
      cumulativeWeight += item.lineTotal;
      const nextCents = Math.round(
        (targetCents * cumulativeWeight) / originalTotal,
      );
      const lineTotal = (nextCents - allocatedCents) / 100;
      allocatedCents = nextCents;
      const taxAmount = round((lineTotal * taxRate) / (100 + taxRate));
      const discount = round((item.discount * totalAmount) / originalTotal);
      const unitPrice = Number(
        ((lineTotal - taxAmount + discount) / item.quantity).toFixed(8),
      );
      await tx.invoiceItem.update({
        where: { id: item.id },
        data: { unitPrice, discount, taxAmount, lineTotal },
      });
      totalTax = round(totalTax + taxAmount);
    }
    const igst = invoice.igst > 0 ? totalTax : 0;
    const cgst = igst > 0 ? 0 : round(totalTax / 2);
    return {
      totalAmount,
      subtotal: round(totalAmount - totalTax),
      cgst,
      sgst: igst > 0 ? 0 : round(totalTax - cgst),
      igst,
    };
  }

  private async setInvoicePaidAmount(
    tx: Prisma.TransactionClient,
    invoice: Invoice,
    paidAmount: number,
  ) {
    const balanceDue = Math.max(
      0,
      Number((invoice.totalAmount - paidAmount).toFixed(2)),
    );
    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        paidAmount,
        balanceDue,
        status:
          balanceDue <= 0.01
            ? InvoiceStatus.PAID
            : paidAmount > 0
              ? InvoiceStatus.PARTIAL
              : InvoiceStatus.CONFIRMED,
      },
    });
  }

  private async adjustAccountPayment(
    tx: Prisma.TransactionClient,
    companyId: string,
    customerId: string,
    delta: number,
  ) {
    // Account receipts are allocated oldest first without allocation rows.
    // Reverse from the newest allocated invoice, preserving direct receipts.
    const invoices = await tx.invoice.findMany({
      where: {
        companyId,
        customerId,
        status: {
          in: [
            InvoiceStatus.CONFIRMED,
            InvoiceStatus.PARTIAL,
            InvoiceStatus.PAID,
          ],
        },
      },
      orderBy: [
        { invoiceDate: delta > 0 ? 'asc' : 'desc' },
        { id: delta > 0 ? 'asc' : 'desc' },
      ],
    });
    let remaining = Math.abs(delta);
    for (const invoice of invoices) {
      if (remaining <= 0.001) break;
      let available = invoice.balanceDue;
      if (delta < 0) {
        const direct = await tx.payment.aggregate({
          where: { companyId, invoiceId: invoice.id },
          _sum: { amount: true },
        });
        available = Math.max(0, invoice.paidAmount - (direct._sum.amount ?? 0));
      }
      const applied = Math.min(remaining, available);
      if (applied <= 0) continue;
      const paidAmount = Number(
        (invoice.paidAmount + (delta > 0 ? applied : -applied)).toFixed(2),
      );
      await this.setInvoicePaidAmount(tx, invoice, paidAmount);
      if (invoice.eventOrderId) {
        await this.syncEventPaid(
          tx,
          companyId,
          invoice.eventOrderId,
          paidAmount,
        );
      }
      remaining = Number((remaining - applied).toFixed(2));
    }
    // Any remainder belongs to opening dues, which have no invoice record.
  }

  // LIST PAYMENTS

  async findAllPayments(filters: PaymentFilterDto, companyId: string) {
    const page = filters.page ?? 1;
    const limit = filters.limit ?? 20;
    const skip = (page - 1) * limit;

    const where: Prisma.PaymentWhereInput = { companyId };

    if (filters.paymentMode) where.paymentMode = filters.paymentMode as any;
    if (filters.customerId) where.customerId = filters.customerId;

    // A payment's source is that of the bill it was made against.
    // COUNTER is everything else, including payments with no bill.
    const fromDelivery: Prisma.PaymentWhereInput = {
      invoice: { is: { deliveryOrder: { isNot: null } } },
    };
    if (filters.source === 'DELIVERY') where.AND = [fromDelivery];
    else if (filters.source === 'COUNTER') where.NOT = fromDelivery;

    if (filters.dateFrom || filters.dateTo) {
      const { start, end } = resolveBillingDateRange(filters);
      where.paymentDate = { gte: start, lte: end };
    }

    if (filters.search?.trim()) {
      const q = filters.search.trim();
      where.OR = [
        { paymentNumber: { contains: q, mode: 'insensitive' } },
        { invoice: { invoiceNumber: { contains: q, mode: 'insensitive' } } },
        { customer: { name: { contains: q, mode: 'insensitive' } } },
        { walkInName: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [total, payments] = await Promise.all([
      this.prisma.payment.count({ where }),
      this.prisma.payment.findMany({
        where,
        skip,
        take: limit,
        // Checkout uses the bill date as paymentDate, often midnight or a
        // backdated day. Show newly recorded receipts first, with a stable
        // tie-breaker for split payments created in the same transaction.
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: {
          customer: { select: { id: true, name: true, phone: true } },
          invoice: {
            select: {
              id: true,
              invoiceNumber: true,
              invoiceDate: true,
              totalAmount: true,
              paidAmount: true,
              eventOrderId: true,
              deliveryOrder: { select: { orderNo: true } },
              _count: { select: { payments: true } },
            },
          },
        },
      }),
    ]);

    const { start: todayStart, end: todayEnd } = resolveBillingDateRange({});

    const todayRange = { gte: todayStart, lte: todayEnd };
    const [todayByMode, periodByMode] = await Promise.all([
      this.prisma.payment.groupBy({
        by: ['paymentMode'],
        where: { companyId, paymentDate: todayRange },
        _sum: { amount: true },
        _count: true,
      }),
      this.prisma.payment.groupBy({
        by: ['paymentMode'],
        where: { ...where, paymentDate: where.paymentDate ?? todayRange },
        _sum: { amount: true },
        _count: true,
      }),
    ]);

    const summarize = (rows: typeof todayByMode) => {
      const summary = {
        CASH: 0,
        UPI: 0,
        CARD: 0,
        BANK_TRANSFER: 0,
        CREDIT: 0,
        total: 0,
        count: 0,
      };
      rows.forEach((row) => {
        const key = row.paymentMode as keyof typeof summary;
        if (key in summary) {
          (summary[key] as number) = row._sum.amount ?? 0;
        }
        summary.total += row._sum.amount ?? 0;
        summary.count += row._count;
      });
      return summary;
    };

    const data = payments.map((p) => ({
      ...p,
      canAdjustInvoiceTotal: Boolean(
        p.invoice &&
        !p.invoice.eventOrderId &&
        p.invoice._count.payments === 1 &&
        Math.abs(p.invoice.paidAmount - p.amount) <= 0.001,
      ),
      invoiceLabel:
        p.invoice?.invoiceNumber ??
        (p.notes?.toLowerCase().includes('opening balance')
          ? 'Opening Balance'
          : 'On Account'),
    }));

    return {
      data,
      todaySummary: summarize(todayByMode),
      summary: summarize(periodByMode),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  //  CORRECT INVOICE

  async correctInvoice(
    companyId: string,
    invoiceId: string,
    dto: CorrectInvoiceDto,
    userId: string,
  ) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, companyId },
    });

    if (!invoice) {
      throw new NotFoundException(`Invoice ${invoiceId} not found`);
    }

    if (invoice.status === 'CANCELLED') {
      throw new BadRequestException('Cannot correct a cancelled invoice');
    }

    if (!dto.paymentMode) {
      throw new BadRequestException('New payment mode is required');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.payment.updateMany({
        where: { invoiceId, companyId },
        data: {
          paymentMode: dto.paymentMode as any,
        },
      });

      if (dto.correctionNote) {
        const existingNotes = invoice.notes ?? '';
        await tx.invoice.update({
          where: { id: invoiceId },
          data: {
            notes: existingNotes
              ? `${existingNotes}\n[CORRECTED ${new Date().toISOString()}] ${dto.correctionNote}`
              : `[CORRECTED ${new Date().toISOString()}] ${dto.correctionNote}`,
          },
        });
      }
    });

    return {
      message: `Invoice ${invoice.invoiceNumber} corrected successfully`,
      invoiceId,
    };
  }

  //  OUTSTANDING DUES

  async getOutstanding(filters: OutstandingFilterDto, companyId: string) {
    const page = filters.page ?? 1;
    const limit = filters.limit ?? 20;
    const skip = (page - 1) * limit;
    const sortBy = filters.sortBy ?? 'risk';
    const now = new Date();

    const where: Prisma.CustomerWhereInput = {
      companyId,
      outstandingBalance: { gt: 0 },
      status: 'ACTIVE',
    };

    // With a source, amounts are worked out per customer, so search and
    // totals are applied after that
    const { source } = filters;

    if (filters.search?.trim()) {
      const q = filters.search.trim();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { customerCode: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q, mode: 'insensitive' } },
      ];
    }

    const isInMemorySort =
      !!source ||
      sortBy === 'risk' ||
      sortBy === 'days' ||
      sortBy === 'lastPaid' ||
      sortBy === 'newest';

    const dbOrderBy: Prisma.CustomerOrderByWithRelationInput =
      sortBy === 'amount'
        ? { outstandingBalance: 'desc' }
        : { outstandingBalance: 'desc' };

    const selectShape = {
      id: true,
      name: true,
      customerCode: true,
      phone: true,
      type: true,
      outstandingBalance: true,
      ledger: {
        where: { entryType: 'PAYMENT' as const },
        orderBy: { entryDate: 'desc' as const },
        take: 1,
        select: { entryDate: true },
      },
      invoices: {
        where: {
          status: { in: [InvoiceStatus.CONFIRMED, InvoiceStatus.PARTIAL] },
          balanceDue: { gt: 0 },
        },
        orderBy: { invoiceDate: 'asc' as const },
        select: {
          invoiceDate: true,
          invoiceNumber: true,
          balanceDue: true,
          deliveryOrder: { select: { orderNo: true } },
        },
      },
    } satisfies Prisma.CustomerSelect;

    const [total, customers] = await Promise.all([
      this.prisma.customer.count({ where }),
      isInMemorySort
        ? this.prisma.customer.findMany({
            where,
            orderBy: dbOrderBy,
            select: selectShape,
          })
        : this.prisma.customer.findMany({
            where,
            orderBy: dbOrderBy,
            skip,
            take: limit,
            select: selectShape,
          }),
    ]);

    //  Enrich with derived fields
    const enriched = customers.flatMap((c) => {
      // Delivery = unpaid delivery bills. Counter = the rest of the balance.
      const deliveryDue = c.invoices.reduce(
        (sum, i) => sum + (i.deliveryOrder ? i.balanceDue : 0),
        0,
      );
      const amount =
        source === 'DELIVERY'
          ? deliveryDue
          : source === 'COUNTER'
            ? c.outstandingBalance - deliveryDue
            : c.outstandingBalance;
      if (source && amount < 0.01) return [];

      const invoices = source
        ? c.invoices.filter(
            (i) => !!i.deliveryOrder === (source === 'DELIVERY'),
          )
        : c.invoices;
      const oldestInvoice = invoices[0];
      const newestInvoice = invoices[invoices.length - 1];
      const lastPayment = c.ledger[0];

      const overdueDays = oldestInvoice
        ? Math.floor(
            (now.getTime() - oldestInvoice.invoiceDate.getTime()) /
              (1000 * 60 * 60 * 24),
          )
        : 0;

      const risk =
        overdueDays > 15 ? 'HIGH' : overdueDays >= 7 ? 'MEDIUM' : 'RECENT';

      return {
        id: c.id,
        name: c.name,
        customerCode: c.customerCode,
        phone: c.phone,
        type: c.type,
        outstandingBalance: Number(amount.toFixed(2)),
        // Everything the customer owes, whatever the filter
        accountBalance: c.outstandingBalance,
        overdueDays,
        risk,
        // Orders behind the unpaid delivery bills
        deliveryOrderNos: invoices.flatMap(
          (i) => i.deliveryOrder?.orderNo ?? [],
        ),
        lastPaid: lastPayment?.entryDate ?? null,
        newestInvoiceDate: newestInvoice?.invoiceDate ?? null,
        oldestUnpaidInvoice: oldestInvoice
          ? {
              number: oldestInvoice.invoiceNumber,
              date: oldestInvoice.invoiceDate,
            }
          : null,
      };
    });

    let filtered = filters.risk
      ? enriched.filter((c) => c.risk === filters.risk)
      : enriched;

    if (source && sortBy === 'amount') {
      filtered = filtered.sort(
        (a, b) => b.outstandingBalance - a.outstandingBalance,
      );
    }

    if (sortBy === 'risk') {
      filtered = filtered.sort(
        (a, b) =>
          b.overdueDays * b.outstandingBalance -
          a.overdueDays * a.outstandingBalance,
      );
    } else if (sortBy === 'days') {
      filtered = filtered.sort((a, b) => b.overdueDays - a.overdueDays);
    } else if (sortBy === 'lastPaid') {
      filtered = filtered.sort((a, b) => {
        if (!a.lastPaid && !b.lastPaid) return 0;
        if (!a.lastPaid) return -1;
        if (!b.lastPaid) return 1;
        return a.lastPaid.getTime() - b.lastPaid.getTime();
      });
    } else if (sortBy === 'newest') {
      // Most recently invoiced customers first
      filtered = filtered.sort((a, b) => {
        const ad = a.newestInvoiceDate?.getTime() ?? 0;
        const bd = b.newestInvoiceDate?.getTime() ?? 0;
        return bd - ad;
      });
    }

    //  Paginate after in-memory sort
    const paginated = isInMemorySort
      ? filtered.slice(skip, skip + limit)
      : filtered;

    //  Summary stats
    const summary = await this.prisma.customer.aggregate({
      where: { companyId, outstandingBalance: { gt: 0 }, status: 'ACTIVE' },
      _sum: { outstandingBalance: true },
      _count: true,
    });

    const highRiskCount = enriched.filter((c) => c.risk === 'HIGH').length;
    const avgOverdue =
      enriched.length > 0
        ? Math.round(
            enriched.reduce((sum, c) => sum + c.overdueDays, 0) /
              enriched.length,
          )
        : 0;

    return {
      data: paginated,
      summary: {
        totalOutstanding: source
          ? Number(
              enriched
                .reduce((sum, c) => sum + c.outstandingBalance, 0)
                .toFixed(2),
            )
          : (summary._sum.outstandingBalance ?? 0),
        customersWithDues: source ? enriched.length : summary._count,
        highRiskCount,
        avgOverdueDays: avgOverdue,
      },
      meta: {
        total: filters.risk || source ? filtered.length : total,
        page,
        limit,
        totalPages: Math.ceil(
          (filters.risk || source ? filtered.length : total) / limit,
        ),
      },
    };
  }

  //  DAILY SUMMARY  (now accepts dateFrom/dateTo range)

  async getDailySummary(
    companyId: string,
    filters: DailySummaryFilterDto,
    client: Prisma.TransactionClient = this.prisma,
  ) {
    const hasDates = !!(filters.date || filters.dateFrom || filters.dateTo);
    const { start, end, isRange } = this.resolveDateRange(filters);
    const dateWhere = hasDates ? { gte: start, lte: end } : undefined;

    // Spread helpers so we apply the date filter only when we have one.
    const invoiceDateFilter: Prisma.InvoiceWhereInput = {
      ...(dateWhere && { invoiceDate: dateWhere }),
      ...(filters.source && {
        deliveryOrder:
          filters.source === 'DELIVERY' ? { isNot: null } : { is: null },
      }),
    };
    const fromDelivery: Prisma.PaymentWhereInput = {
      invoice: { is: { deliveryOrder: { isNot: null } } },
    };
    const paymentDateFilter: Prisma.PaymentWhereInput = {
      ...(dateWhere && { paymentDate: dateWhere }),
      ...(filters.source === 'DELIVERY' && { AND: [fromDelivery] }),
      ...(filters.source === 'COUNTER' && { NOT: fromDelivery }),
    };
    const customerDateFilter = dateWhere ? { createdAt: dateWhere } : {};

    const [invoiceStats, paymentStats, newCustomers, topProducts, creditStats] =
      await Promise.all([
        client.invoice.aggregate({
          where: {
            companyId,
            ...invoiceDateFilter,
            status: { not: InvoiceStatus.CANCELLED },
          },
          _sum: { totalAmount: true, balanceDue: true },
          _count: true,
        }),
        client.payment.groupBy({
          by: ['paymentMode'],
          where: { companyId, ...paymentDateFilter },
          _sum: { amount: true },
          _count: true,
        }),
        client.customer.count({
          where: { companyId, ...customerDateFilter },
        }),
        client.invoiceItem.groupBy({
          by: ['productId', 'productName'],
          where: {
            companyId,
            invoice: {
              ...invoiceDateFilter,
              status: { not: InvoiceStatus.CANCELLED },
            },
          },
          _sum: { quantity: true, lineTotal: true },
          orderBy: { _sum: { lineTotal: 'desc' } },
          take: 5,
        }),

        client.invoice.aggregate({
          where: {
            companyId,
            ...invoiceDateFilter,
            status: { in: [InvoiceStatus.CONFIRMED, InvoiceStatus.PARTIAL] },
            balanceDue: { gt: 0 },
          },
          _sum: { balanceDue: true, totalAmount: true },
          _count: true,
        }),
      ]);

    const payments: Record<string, number> = {
      CASH: 0,
      UPI: 0,
      BANK_TRANSFER: 0,
      CREDIT: 0,
    };
    let totalPaymentsReceived = 0;
    paymentStats.forEach((row) => {
      payments[row.paymentMode] = row._sum.amount ?? 0;
      totalPaymentsReceived += row._sum.amount ?? 0;
    });

    return {
      period: {
        from: hasDates ? formatBillingDate(start) : null,
        to: hasDates ? formatBillingDate(end) : null,
        isRange,
        allTime: !hasDates,
      },

      date: hasDates ? formatBillingDate(start) : null,
      invoices: {
        count: invoiceStats._count,
        totalBilled: invoiceStats._sum.totalAmount ?? 0,
        totalPending: invoiceStats._sum.balanceDue ?? 0,
      },
      payments: { ...payments, total: totalPaymentsReceived },

      creditSales: creditStats._sum.balanceDue ?? 0,
      creditSalesCount: creditStats._count,
      newCustomers,
      topProducts: topProducts.map((p) => ({
        productId: p.productId,
        name: p.productName,
        quantity: p._sum.quantity ?? 0,
        revenue: p._sum.lineTotal ?? 0,
      })),
    };
  }

  async getDayClosingReport(companyId: string, filters: DailySummaryFilterDto) {
    const { start, end, from, to } = resolveBillingDateRange(filters);
    return this.prisma.$transaction(
      async (tx) => {
        const [summary, customers] = await Promise.all([
          this.getDailySummary(companyId, { dateFrom: from, dateTo: to }, tx),
          getDayClosingCustomers(tx, companyId, start, end),
        ]);
        const totals = customers.customerTotals;
        return {
          ...summary,
          invoices: { ...summary.invoices, totalPending: totals.creditSales },
          payments: {
            CASH: totals.cash,
            UPI: totals.upi,
            CARD: totals.card,
            BANK_TRANSFER: totals.bank,
            CREDIT: 0,
            total: totals.totalCollected,
          },
          creditSales: totals.creditSales,
          ...customers,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        timeout: 30000,
      },
    );
  }

  async deleteInvoice(invoiceId: string, companyId: string, userId: string) {
    return this.prisma.$transaction(
      async (tx) => {
        const invoice = await tx.invoice.findFirst({
          where: { id: invoiceId, companyId },
          include: {
            items: true,
            payments: true,
          },
        });

        if (!invoice) {
          throw new NotFoundException('Invoice not found');
        }

        if (invoice.eventOrderId) {
          throw new BadRequestException(
            'This invoice belongs to an event order. Delete it from Event Orders.',
          );
        }

        // Cancellation already restored the goods. Never restock them twice.
        const itemsToRestore =
          invoice.status === InvoiceStatus.CANCELLED ? [] : invoice.items;
        if (invoice.status !== InvoiceStatus.CANCELLED)
          await this.undoJars(tx, invoice.id, invoice.customerId);
        for (const item of itemsToRestore) {
          const updated = await tx.product.update({
            where: { id: item.productId },
            data: { stock: { increment: item.quantity } },
            select: { stock: true, status: true },
          });

          if (
            updated.stock > 0 &&
            updated.status === ProductStatus.OUT_OF_STOCK
          ) {
            await tx.product.update({
              where: { id: item.productId },
              data: { status: ProductStatus.ACTIVE },
            });
          }

          await tx.stockMovement.create({
            data: {
              companyId,
              productId: item.productId,
              productName: item.productName,
              sku: item.sku,
              unit: item.unit,
              type: MovementType.STOCK_IN,
              source: MovementSource.CUSTOMER_RETURN,
              quantity: item.quantity,
              balanceAfter: updated.stock,
              referenceId: invoice.invoiceNumber,
              remarks: `Stock restored from deleted invoice ${invoice.invoiceNumber}`,
              createdById: userId,
            },
          });
        }

        if (invoice.customerId) {
          await splitCombinedExtraPayments(tx, companyId, invoice.customerId);
          const ledgerWhere: Prisma.CustomerLedgerWhereInput = {
            companyId,
            customerId: invoice.customerId,
            OR: [
              {
                referenceNo: invoice.invoiceNumber,
                entryType: { in: ['INVOICE', 'CREDIT_NOTE'] },
              },
              {
                referenceNo: {
                  in: invoice.payments.map((payment) => payment.paymentNumber),
                },
                entryType: 'PAYMENT',
              },
            ],
          };
          const removedEntries = await tx.customerLedger.findMany({
            where: ledgerWhere,
          });
          // Remove the sale and only its linked receipts. On-account receipts
          // remain as customer credit, even if allocated to this invoice earlier.
          const hasInvoiceEntry = removedEntries.some(
            (entry) => entry.entryType === 'INVOICE',
          );
          const balanceToReverse = hasInvoiceEntry
            ? removedEntries.reduce(
                (sum, entry) => sum + entry.debitAmount - entry.creditAmount,
                0,
              )
            : invoice.status === InvoiceStatus.CANCELLED
              ? 0
              : invoice.totalAmount -
                invoice.payments.reduce(
                  (sum, payment) => sum + payment.amount,
                  0,
                );
          const customer = await tx.customer.update({
            where: { id: invoice.customerId },
            data: {
              outstandingBalance: {
                decrement: Number(balanceToReverse.toFixed(2)),
              },
            },
            select: { outstandingBalance: true },
          });
          await tx.customerLedger.deleteMany({ where: ledgerWhere });
          await rebuildCustomerLedger(
            tx,
            companyId,
            invoice.customerId,
            customer.outstandingBalance,
          );
        }

        // Delete payments explicitly (in case cascade isn't set on the FK).
        await tx.payment.deleteMany({
          where: { invoiceId: invoice.id, companyId },
        });

        // Finally, delete the invoice. InvoiceItem rows cascade-delete via FK.
        await tx.invoice.delete({
          where: { id: invoice.id },
        });

        // On-account money that had paid this bill is still the customer's.
        // Move it to their oldest open bills so those match the due again.
        const freed = Number(
          (
            invoice.paidAmount -
            invoice.payments.reduce((sum, payment) => sum + payment.amount, 0)
          ).toFixed(2),
        );
        if (invoice.customerId && freed > 0) {
          await this.adjustAccountPayment(
            tx,
            companyId,
            invoice.customerId,
            freed,
          );
        }

        return {
          success: true,
          message: `Invoice ${invoice.invoiceNumber} deleted. Stock restored, outstanding rolled back.`,
          restoredItems: itemsToRestore.length,
          refundedPayments: invoice.payments.length,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  // ─── EVENT ORDER → INVOICE (no stock movement) ───
  async createEventInvoice(
    tx: Prisma.TransactionClient,
    p: {
      companyId: string;
      userId: string;
      eventOrderId: string;
      eventNumber: string;
      eventName: string;
      eventDate: Date;
      customerId?: string | null;
      customerName: string;
      customerPhone?: string | null;
      items: {
        productId: string;
        productName: string;
        sku: string;
        unit: string;
        quantity: number;
        unitPrice: number;
        lineTotal: number;
      }[];
      taxableAmount: number;
      discount: number;
      gstEnabled: boolean;
      gstRate: number;
      cgst: number;
      sgst: number;
      totalAmount: number;
    },
  ) {
    const invoiceNumber = await this.generateInvoiceNumber(tx, p.companyId);

    const invoice = await tx.invoice.create({
      data: {
        invoiceNumber,
        companyId: p.companyId,
        createdById: p.userId,
        eventOrderId: p.eventOrderId,
        customerId: p.customerId ?? null,
        walkInName: p.customerId ? null : p.customerName,
        walkInPhone: p.customerId ? null : (p.customerPhone ?? null),
        invoiceType: p.customerId ? InvoiceType.SALE : InvoiceType.WALK_IN,
        gstEnabled: p.gstEnabled,
        gstRate: p.gstEnabled ? p.gstRate : 0,
        notes: `Event ${p.eventNumber} - ${p.eventName}${
          p.discount > 0 ? ` (discount ₹${p.discount})` : ''
        }`,
        dueDate: p.eventDate,
        subtotal: p.taxableAmount,
        cgst: p.cgst,
        sgst: p.sgst,
        igst: 0,
        totalAmount: p.totalAmount,
        balanceDue: p.totalAmount,
        paidAmount: 0,
        status: InvoiceStatus.CONFIRMED,
        items: {
          create: p.items.map((i) => ({
            productId: i.productId,
            productName: i.productName,
            sku: i.sku,
            unit: i.unit,
            quantity: i.quantity,
            unitPrice: i.unitPrice,
            discount: 0,
            taxAmount: 0,
            lineTotal: i.lineTotal,
            companyId: p.companyId,
          })),
        },
      },
    });

    if (p.customerId) {
      const c = await tx.customer.update({
        where: { id: p.customerId },
        data: { outstandingBalance: { increment: p.totalAmount } },
        select: { outstandingBalance: true },
      });

      await tx.customerLedger.create({
        data: {
          customerId: p.customerId,
          companyId: p.companyId,
          entryType: 'INVOICE',
          referenceNo: invoiceNumber,
          description: `Invoice ${invoiceNumber} (Event ${p.eventNumber})`,
          debitAmount: p.totalAmount,
          creditAmount: 0,
          cgst: p.cgst,
          sgst: p.sgst,
          igst: 0,
          balance: c.outstandingBalance,
          entryDate: new Date(),
        },
      });
    }

    return invoice;
  }

  // Mirrors an event payment into Billing → Payments. Skips older events with no invoice.
  async applyEventPayment(
    tx: Prisma.TransactionClient,
    p: {
      companyId: string;
      userId: string;
      eventOrderId: string;
      amount: number;
      paymentMode: PaymentMode;
      referenceId?: string;
      notes?: string;
    },
  ) {
    const invoice = await tx.invoice.findUnique({
      where: { eventOrderId: p.eventOrderId },
    });
    if (!invoice || invoice.status === InvoiceStatus.CANCELLED) return;
    if (p.amount > invoice.balanceDue + 0.01) {
      throw new BadRequestException(
        `Only ₹${Math.max(0, invoice.balanceDue)} is still due on ${invoice.invoiceNumber}. ` +
          `Check Billing → Payments: this event may already be paid there.`,
      );
    }

    const paymentNumber = await this.generatePaymentNumber(tx, p.companyId);

    await tx.payment.create({
      data: {
        paymentNumber,
        customerId: invoice.customerId,
        walkInName: invoice.walkInName,
        walkInPhone: invoice.walkInPhone,
        invoiceId: invoice.id,
        companyId: p.companyId,
        createdById: p.userId,
        amount: p.amount,
        paymentMode: p.paymentMode,
        referenceId: p.referenceId ?? null,
        notes: p.notes ?? `Event payment (${invoice.invoiceNumber})`,
        paymentDate: new Date(),
      },
    });

    const newPaid = +(invoice.paidAmount + p.amount).toFixed(2);
    const newBalance = Math.max(0, +(invoice.totalAmount - newPaid).toFixed(2));

    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        paidAmount: newPaid,
        balanceDue: newBalance,
        status: newBalance <= 0.01 ? InvoiceStatus.PAID : InvoiceStatus.PARTIAL,
      },
    });

    if (invoice.customerId) {
      const c = await tx.customer.update({
        where: { id: invoice.customerId },
        data: { outstandingBalance: { decrement: p.amount } },
        select: { outstandingBalance: true },
      });

      await tx.customerLedger.create({
        data: {
          customerId: invoice.customerId,
          companyId: p.companyId,
          entryType: 'PAYMENT',
          paymentMode: p.paymentMode,
          referenceNo: paymentNumber,
          description: `Payment against ${invoice.invoiceNumber}`,
          debitAmount: 0,
          creditAmount: p.amount,
          balance: c.outstandingBalance,
          entryDate: new Date(),
        },
      });
    }
  }

  // Cancel/delete the event's invoice. Stock is NOT touched (event module owns it).
  async removeEventInvoice(
    tx: Prisma.TransactionClient,
    companyId: string,
    eventOrderId: string,
    mode: 'CANCEL' | 'DELETE',
  ) {
    const invoice = await tx.invoice.findUnique({ where: { eventOrderId } });
    if (!invoice) return;

    if (invoice.customerId && invoice.balanceDue > 0) {
      const c = await tx.customer.update({
        where: { id: invoice.customerId },
        data: { outstandingBalance: { decrement: invoice.balanceDue } },
        select: { outstandingBalance: true },
      });

      await tx.customerLedger.create({
        data: {
          customerId: invoice.customerId,
          companyId,
          entryType: 'CREDIT_NOTE',
          referenceNo: invoice.invoiceNumber,
          description: `Event ${mode === 'CANCEL' ? 'cancelled' : 'deleted'}: ${invoice.invoiceNumber}`,
          debitAmount: 0,
          creditAmount: invoice.balanceDue,
          balance: c.outstandingBalance,
          entryDate: new Date(),
        },
      });
    }

    if (mode === 'CANCEL') {
      await tx.invoice.update({
        where: { id: invoice.id },
        data: { status: InvoiceStatus.CANCELLED, balanceDue: 0 },
      });
    } else {
      await tx.payment.deleteMany({ where: { invoiceId: invoice.id } });
      await tx.invoice.delete({ where: { id: invoice.id } });
    }
  }
  // GET POS PRODUCTS

  async getPOSProducts(companyId: string, search?: string) {
    const where: Prisma.ProductWhereInput = {
      companyId,
      status: 'ACTIVE',
      stock: { gt: this.prisma.product.fields.reserved },
      category: {
        name: 'Finished Goods',
      },
      isSellable: true,
    };

    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { sku: { contains: search, mode: 'insensitive' } },
      ];
    }

    return this.prisma.product.findMany({
      where,
      include: { category: { select: { id: true, name: true, color: true } } },
      orderBy: { name: 'asc' },
    });
  }

  //  GET CUSTOMER PRICE

  async getCustomerPrice(
    customerId: string,
    productId: string,
    companyId: string,
  ): Promise<number> {
    const now = new Date();

    const customPricing = await this.prisma.customerPricing.findFirst({
      where: {
        customerId,
        productId,
        companyId,
        isActive: true,
        effectiveFrom: { lte: now },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }],
      },
    });

    if (customPricing) return customPricing.customerPrice;

    const product = await this.prisma.product.findFirst({
      where: { id: productId, companyId },
      select: { basePrice: true },
    });

    return product?.basePrice ?? 0;
  }

  // DAILY SALES REPORT
  // @Cron('* * * * *')
  @Cron('0 15 * * *')
  async sendDailySalesReport(): Promise<void> {
    this.logger.log('📊 Running daily sales report cron job...');

    try {
      // Get all companies  each company gets their own report
      const companies = await this.prisma.company.findMany({
        where: { isActive: true },
        select: { id: true, name: true },
      });
      const todayIST = new Date().toLocaleDateString('en-CA', {
        timeZone: 'Asia/Kolkata',
      });

      for (const company of companies) {
        try {
          const summary = await this.getDailySummary(company.id, {
            date: todayIST,
          });

          // skip companies with zero activity today
          if (
            summary.invoices.count === 0 &&
            summary.newCustomers === 0 &&
            summary.payments.total === 0
          ) {
            this.logger.log(`⏭️ Skipping ${company.name} — no activity today`);
            continue;
          }

          await this.notifications.notifyDailySummary({
            companyName: company.name,
            date: new Date().toLocaleDateString('en-IN', {
              timeZone: 'Asia/Kolkata',
              day: '2-digit',
              month: 'short',
              year: 'numeric',
            }),
            totalSales: summary.invoices.totalBilled,
            invoiceCount: summary.invoices.count,
            unpaidInvoiceCount: summary.creditSalesCount,
            newCustomers: summary.newCustomers,
            unpaidAmount: summary.creditSales,
          });

          this.logger.log(`✅ Daily report sent for ${company.name}`);
        } catch (companyError) {
          this.logger.error(
            `Failed to send report for ${company.name}: ${companyError}`,
          );
        }
      }
    } catch (error) {
      this.logger.error(`Daily sales cron job failed: ${error}`);
    }
  }
}
