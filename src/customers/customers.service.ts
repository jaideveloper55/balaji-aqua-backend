import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateCustomerDto } from './dto/create-customer.dto';
import { QueryCustomerDto } from './dto/query-customer.dto';
import { QueryLedgerDto } from './dto/query-ledger.dto';
import { CreateLedgerEntryDto } from './dto/customer-ledger.dto';
import {
  CreateCustomerPricingDto,
  UpdateCustomerPricingDto,
} from './dto/customer-pricing.dto';
import { UpdateCustomerDto } from './dto/Update query customer.dto';
import { Prisma } from '@prisma/client';

@Injectable()
export class CustomersService {
  constructor(private readonly prisma: PrismaService) {}

  // HELPER: Generate CUS-001, CUS-002...
  private async generateCustomerCode(
    client: Prisma.TransactionClient | PrismaService,
    companyId: string,
  ): Promise<string> {
    const last = await client.customer.findFirst({
      where: { companyId, customerCode: { startsWith: 'CUS-' } },
      orderBy: { customerCode: 'desc' },
      select: { customerCode: true },
    });

    let nextSerial = 1;
    if (last?.customerCode) {
      const lastSerial = parseInt(last.customerCode.slice(4), 10);
      if (!isNaN(lastSerial)) nextSerial = lastSerial + 1;
    }

    return `CUS-${String(nextSerial).padStart(3, '0')}`;
  }

  // CREATE — POST /customers

  async create(createCustomerDto: CreateCustomerDto, companyId: string) {
    const existing = await this.prisma.customer.findFirst({
      where: { phone: createCustomerDto.phone, companyId },
    });
    if (existing) {
      throw new ConflictException(
        `Phone ${createCustomerDto.phone} already exists`,
      );
    }

    const MAX_ATTEMPTS = 3;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        return await this.prisma.$transaction(async (tx) => {
          const customerCode = await this.generateCustomerCode(tx, companyId);

          return tx.customer.create({
            data: {
              ...createCustomerDto,
              customerCode,
              companyId,
              status: 'ACTIVE',
            },
          });
        });
      } catch (err) {
        const isCodeCollision =
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002' &&
          (err.meta?.target as string[])?.includes('customerCode');

        if (!isCodeCollision || attempt === MAX_ATTEMPTS) throw err;
      }
    }

    throw new Error('Failed to create customer after multiple attempts');
  }

  // LIST — GET /customers
  async findAll(companyId: string, query: QueryCustomerDto) {
    const {
      status,
      type,
      search,
      fromDate,
      toDate,
      page = 1,
      limit = 10,
      sortBy = 'createdAt',
      sortOrder = 'desc',
    } = query;

    const where: any = { companyId };
    if (status) where.status = status;
    if (type) where.type = type;
    if (fromDate || toDate) {
      where.createdAt = {};
      if (fromDate) where.createdAt.gte = new Date(fromDate);
      if (toDate) {
        const end = new Date(toDate);
        end.setHours(23, 59, 59, 999);
        where.createdAt.lte = end;
      }
    }
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { phone: { contains: search, mode: 'insensitive' } },
        { customerCode: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [customers, total] = await Promise.all([
      this.prisma.customer.findMany({
        where,
        orderBy: { [sortBy]: sortOrder },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          customerCode: true,
          name: true,
          phone: true,
          email: true,
          gstNumber: true,
          type: true,
          status: true,
          outstandingBalance: true,
          deliveryFrequency: true,
          paymentMode: true,
          createdAt: true,
        },
      }),
      this.prisma.customer.count({ where }),
    ]);

    return {
      data: customers,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        hasNextPage: page * limit < total,
        hasPrevPage: page > 1,
      },
    };
  }

  // GET ONE — GET /customers/:id
  async findOne(id: string, companyId: string) {
    const customer = await this.prisma.customer.findFirst({
      where: { id, companyId },
    });
    if (!customer) throw new NotFoundException(`Customer #${id} not found`);
    return customer;
  }

  // GET DETAIL — GET /customers/:id/detail
  async findDetail(id: string, companyId: string) {
    const customer = await this.prisma.customer.findFirst({
      where: { id, companyId },
      // Include counts for the 4 stat cards at the top of detail page
      include: {
        _count: {
          select: {
            ledger: true,
            pricing: true,
          },
        },
      },
    });
    if (!customer) throw new NotFoundException(`Customer #${id} not found`);

    // Calculate ledger summary stats for the header cards
    const ledgerSummary = await this.prisma.customerLedger.aggregate({
      where: { customerId: id, companyId },
      _sum: { debitAmount: true, creditAmount: true },
      _max: { entryDate: true },
      _min: { entryDate: true },
      _count: true,
    });

    // Total orders = count of INVOICE type entries only
    const totalOrders = await this.prisma.customerLedger.count({
      where: { customerId: id, companyId, entryType: 'INVOICE' },
    });

    return {
      // Basic customer info (Overview tab left panel)
      id: customer.id,
      customerCode: customer.customerCode,
      name: customer.name,
      phone: customer.phone,
      email: customer.email,
      gstNumber: customer.gstNumber,
      type: customer.type,
      status: customer.status,
      // Address
      addressLine1: customer.addressLine1,
      addressLine2: customer.addressLine2,
      city: customer.city,
      state: customer.state,
      pincode: customer.pincode,
      landmark: customer.landmark,
      // Account details (Overview tab right panel)
      deliveryFrequency: customer.deliveryFrequency,
      paymentMode: customer.paymentMode,
      notes: customer.notes,
      createdAt: customer.createdAt,

      // The 4 stat cards at the top of the detail page:
      summary: {
        totalOrders,
        outstandingBalance: customer.outstandingBalance,
        memberSince: customer.createdAt,
        lastOrderDate: ledgerSummary._max.entryDate,
      },
    };
  }

  // UPDATE — PATCH /customers/:id
  async update(
    id: string,
    updateCustomerDto: UpdateCustomerDto,
    companyId: string,
  ) {
    await this.findOne(id, companyId);
    if (updateCustomerDto.phone) {
      const conflict = await this.prisma.customer.findFirst({
        where: { phone: updateCustomerDto.phone, companyId, NOT: { id } },
      });
      if (conflict) {
        throw new ConflictException(
          `Phone ${updateCustomerDto.phone} is already used`,
        );
      }
    }

    const { outstandingBalance, ...data } = updateCustomerDto;
    return this.prisma.$transaction(async (tx) => {
      if (outstandingBalance !== undefined) {
        // Lock the row so a bill or payment saved meanwhile is not overwritten.
        await tx.$queryRaw`SELECT id FROM customers WHERE id = ${id} AND "companyId" = ${companyId} FOR UPDATE`;
        const current = await tx.customer.findUniqueOrThrow({
          where: { id },
          select: { outstandingBalance: true },
        });
        if (Math.abs(outstandingBalance - current.outstandingBalance) > 0.001) {
          await this.assertNoTransactions(
            tx,
            id,
            companyId,
            current.outstandingBalance,
          );
          return tx.customer.update({
            where: { id },
            data: { ...data, outstandingBalance },
          });
        }
      }
      return tx.customer.update({ where: { id }, data });
    });
  }

  // Bills and payments own the balance once they exist. The opening balance can
  // only be typed in while the customer has none.
  private async assertNoTransactions(
    tx: Prisma.TransactionClient,
    customerId: string,
    companyId: string,
    currentDue: number,
  ) {
    const where = { customerId, companyId };
    const [ledger, invoices, payments] = await Promise.all([
      tx.customerLedger.count({ where }),
      tx.invoice.count({ where }),
      tx.payment.count({ where }),
    ]);
    if (ledger + invoices + payments > 0) {
      throw new BadRequestException(
        `Opening balance cannot be changed after bills or payments exist. ` +
          `The current due is ₹${currentDue}. Refresh the page and try again.`,
      );
    }
  }

  // DELETE — DELETE /customers/:id

  async remove(id: string, companyId: string) {
    const customer = await this.findOne(id, companyId);
    if (customer.jarsHeld > 0) {
      throw new ConflictException(
        `${customer.name} still has ${customer.jarsHeld} jars. Collect them or mark them lost first.`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.customerLedger.deleteMany({
        where: { customerId: id, companyId },
      });

      await tx.customerPricing.deleteMany({
        where: { customerId: id, companyId },
      });

      await tx.customer.delete({ where: { id } });
    });

    return { message: `${customer.name} deleted successfully`, id };
  }

  // EXPORT — GET /customers/export
  async exportCustomers(companyId: string, query: QueryCustomerDto) {
    const { status, type, search } = query;
    const where: any = { companyId };
    if (status) where.status = status;
    if (type) where.type = type;
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { phone: { contains: search, mode: 'insensitive' } },
      ];
    }
    return this.prisma.customer.findMany({ where, orderBy: { name: 'asc' } });
  }

  // STATS — GET /customers/stats
  async getStats(companyId: string) {
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const [
      total,
      byStatus,
      byType,
      topOutstanding,
      outstandingAggregate,
      newThisMonth,
    ] = await Promise.all([
      this.prisma.customer.count({ where: { companyId } }),
      this.prisma.customer.groupBy({
        by: ['status'],
        where: { companyId },
        _count: true,
      }),
      this.prisma.customer.groupBy({
        by: ['type'],
        where: { companyId },
        _count: true,
      }),
      this.prisma.customer.findMany({
        where: { companyId, outstandingBalance: { gt: 0 } },
        orderBy: { outstandingBalance: 'desc' },
        take: 5,
        select: {
          id: true,
          name: true,
          customerCode: true,
          outstandingBalance: true,
        },
      }),
      this.prisma.customer.aggregate({
        where: { companyId, outstandingBalance: { gt: 0 } },
        _sum: { outstandingBalance: true },
        _count: true,
      }),
      this.prisma.customer.count({
        where: { companyId, createdAt: { gte: startOfMonth } },
      }),
    ]);

    return {
      total,
      totalOutstanding: Number(
        outstandingAggregate._sum.outstandingBalance ?? 0,
      ),
      customersWithDues: outstandingAggregate._count,
      newThisMonth,
      byStatus,
      byType,
      topOutstanding,
    };
  }

  // PRICING TAB METHODS

  // GET PRICING — GET /customers/:id/pricing
  async getPricing(customerId: string, companyId: string) {
    await this.findOne(customerId, companyId);

    const pricing = await this.prisma.customerPricing.findMany({
      where: { customerId, companyId },
      orderBy: { createdAt: 'desc' },
    });

    // Count of active rules — "2 active price rules" shown in the tab header
    const activeCount = pricing.filter((p) => p.isActive).length;

    return { data: pricing, activeCount };
  }

  // ADD PRICING — POST /customers/:id/pricing
  async addPricing(
    customerId: string,
    dto: CreateCustomerPricingDto,
    companyId: string,
  ) {
    await this.findOne(customerId, companyId);

    const product = await this.prisma.product.findFirst({
      where: { id: dto.productId, companyId },
    });
    if (!product) {
      throw new NotFoundException(
        `Product #${dto.productId} not found in this company`,
      );
    }

    // Check if an active price already exists for this product+customer combo
    const existing = await this.prisma.customerPricing.findFirst({
      where: {
        customerId,
        productId: dto.productId,
        companyId,
        isActive: true,
      },
    });

    if (existing) {
      throw new ConflictException(
        `An active price rule already exists for this product. Deactivate it first.`,
      );
    }

    return this.prisma.customerPricing.create({
      data: {
        customerId,
        companyId,
        productId: dto.productId,
        customerPrice: dto.customerPrice,
        effectiveFrom: dto.effectiveFrom
          ? new Date(dto.effectiveFrom)
          : new Date(),
        effectiveTo: dto.effectiveTo ? new Date(dto.effectiveTo) : null,
        isActive: true,
      },
    });
  }

  // UPDATE PRICING — PATCH /customers/:id/pricing/:pricingId
  async updatePricing(
    customerId: string,
    pricingId: string,
    dto: UpdateCustomerPricingDto,
    companyId: string,
  ) {
    await this.findOne(customerId, companyId);

    const pricing = await this.prisma.customerPricing.findFirst({
      where: { id: pricingId, customerId, companyId },
    });
    if (!pricing)
      throw new NotFoundException(`Pricing rule #${pricingId} not found`);

    if (dto.productId !== undefined) {
      const product = await this.prisma.product.findFirst({
        where: { id: dto.productId, companyId },
      });
      if (!product) {
        throw new NotFoundException(
          `Product #${dto.productId} not found in this company`,
        );
      }
    }

    return this.prisma.customerPricing.update({
      where: { id: pricingId },
      data: {
        ...dto,
        effectiveFrom: dto.effectiveFrom
          ? new Date(dto.effectiveFrom)
          : undefined,
        effectiveTo: dto.effectiveTo ? new Date(dto.effectiveTo) : undefined,
      },
    });
  }

  // DELETE PRICING — DELETE /customers/:id/pricing/:pricingId
  async deletePricing(
    customerId: string,
    pricingId: string,
    companyId: string,
  ) {
    await this.findOne(customerId, companyId);
    const pricing = await this.prisma.customerPricing.findFirst({
      where: { id: pricingId, customerId, companyId },
    });
    if (!pricing) throw new NotFoundException(`Pricing rule not found`);
    await this.prisma.customerPricing.delete({ where: { id: pricingId } });
    return { message: 'Price rule deleted', id: pricingId };
  }

  // LEDGER TAB METHODS

  // GET LEDGER — GET /customers/:id/ledger
  async getLedger(
    customerId: string,
    companyId: string,
    query: QueryLedgerDto,
  ) {
    const customer = await this.findOne(customerId, companyId);

    const { entryType, search, page = 1, limit = 50 } = query;

    const fromDate = query.fromDate ?? query.startDate;
    const toDate = query.toDate ?? query.endDate;

    const where: any = { customerId, companyId };
    if (entryType) where.entryType = entryType;
    if (fromDate || toDate) {
      where.entryDate = {};
      if (fromDate) where.entryDate.gte = new Date(fromDate);
      if (toDate) {
        const end = new Date(toDate);
        end.setHours(23, 59, 59, 999);
        where.entryDate.lte = end;
      }
    }
    if (search) {
      where.OR = [
        { description: { contains: search, mode: 'insensitive' } },
        { referenceNo: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [entries, totals, openBills] = await Promise.all([
      this.prisma.customerLedger.findMany({
        where,
        orderBy: [{ entryDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),

      this.prisma.customerLedger.aggregate({
        where: { customerId, companyId },
        _sum: {
          debitAmount: true,
          creditAmount: true,
          cgst: true,
          sgst: true,
          igst: true,
        },
        _count: true,
      }),

      this.prisma.invoice.aggregate({
        where: {
          customerId,
          companyId,
          status: { in: ['CONFIRMED', 'PARTIAL'] },
        },
        _sum: { balanceDue: true },
      }),
    ]);

    const totalDebit = totals._sum.debitAmount ?? 0;
    const totalCredit = totals._sum.creditAmount ?? 0;

    return {
      summary: {
        totalDebit,
        totalCredit,
        // Dues brought in when the customer was added have no ledger row.
        openingBalance: Number(
          (customer.outstandingBalance - totalDebit + totalCredit).toFixed(2),
        ),
        outstanding: customer.outstandingBalance,
        // More than `outstanding` means some bills miss a saved payment.
        openInvoiceDue: Number((openBills._sum.balanceDue ?? 0).toFixed(2)),
        totalEntries: totals._count,
        totalCgst: totals._sum.cgst ?? 0,
        totalSgst: totals._sum.sgst ?? 0,
        totalIgst: totals._sum.igst ?? 0,
      },
      data: entries,

      pagination: {
        page,
        limit,
        total: totals._count,
        totalPages: Math.ceil(totals._count / limit),
      },
    };
  }

  // ADD LEDGER ENTRY — POST /customers/:id/ledger
  async addLedgerEntry(
    customerId: string,
    dto: CreateLedgerEntryDto,
    companyId: string,
  ) {
    await this.findOne(customerId, companyId);

    if (!dto.debitAmount && !dto.creditAmount) {
      throw new BadRequestException(
        'Either debitAmount or creditAmount must be provided',
      );
    }

    const debit = dto.debitAmount ?? 0;
    const credit = dto.creditAmount ?? 0;

    return this.prisma.$transaction(async (tx) => {
      const lastEntry = await tx.customerLedger.findFirst({
        where: { customerId, companyId },
        orderBy: [{ entryDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        select: { balance: true },
      });

      const previousBalance = lastEntry?.balance ?? 0;
      const newBalance = previousBalance + debit - credit;

      const entry = await tx.customerLedger.create({
        data: {
          customerId,
          companyId,
          entryType: dto.entryType,
          referenceNo: dto.referenceNo,
          description: dto.description,
          debitAmount: debit,
          creditAmount: credit,
          cgst: dto.cgst ?? 0,
          sgst: dto.sgst ?? 0,
          igst: dto.igst ?? 0,
          balance: newBalance,
          entryDate: new Date(dto.entryDate),
        },
      });

      await tx.customer.update({
        where: { id: customerId },
        data: { outstandingBalance: newBalance > 0 ? newBalance : 0 },
      });

      return entry;
    });
  }

  // EXPORT LEDGER — GET /customers/:id/ledger/export
  async exportLedger(
    customerId: string,
    companyId: string,
    query: QueryLedgerDto,
  ) {
    await this.findOne(customerId, companyId);

    const { entryType } = query;
    const fromDate = query.fromDate ?? query.startDate;
    const toDate = query.toDate ?? query.endDate;

    const where: any = { customerId, companyId };
    if (entryType) where.entryType = entryType;
    if (fromDate || toDate) {
      where.entryDate = {};
      if (fromDate) where.entryDate.gte = new Date(fromDate);
      if (toDate) {
        const end = new Date(toDate);
        end.setHours(23, 59, 59, 999);
        where.entryDate.lte = end;
      }
    }

    const entries = await this.prisma.customerLedger.findMany({
      where,
      orderBy: [{ entryDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
    });

    return {
      entries,
      exportedAt: new Date(),
      totalEntries: entries.length,
    };
  }
}
