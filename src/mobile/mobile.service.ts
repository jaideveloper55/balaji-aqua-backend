import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CustomerStatus, Prisma, ProductStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { customerRates } from '../customers/customer-rates';
import {
  CustomerFilter,
  QueryMobileCustomersDto,
} from './dto/query-mobile-customers.dto';

const customerSelect = {
  id: true,
  name: true,
  phone: true,
  city: true,
  landmark: true,
  outstandingBalance: true,
  jarsHeld: true,
} satisfies Prisma.CustomerSelect;

type CustomerRow = Prisma.CustomerGetPayload<{ select: typeof customerSelect }>;

const toCustomerView = (c: CustomerRow) => ({
  id: c.id,
  name: c.name,
  phone: c.phone,
  area: c.landmark || c.city || '',
  outstanding: Math.round(c.outstandingBalance * 100) / 100,
  jarsHeld: c.jarsHeld,
});

const productSelect = {
  id: true,
  name: true,
  unit: true,
  basePrice: true,
  stock: true,
  reserved: true,
  isJar: true,
} satisfies Prisma.ProductSelect;

type ProductRow = Prisma.ProductGetPayload<{ select: typeof productSelect }>;

const toProductView = (p: ProductRow, rate?: number) => ({
  id: p.id,
  name: p.name,
  unit: p.unit,
  price: p.basePrice,
  unitPrice: rate ?? p.basePrice,
  stock: Math.max(0, p.stock - p.reserved), // units held for orders can't be sold
  isJar: p.isJar,
});

const FILTERS: Record<CustomerFilter, Prisma.CustomerWhereInput> = {
  all: {},
  // Half a paisa: sums of decimals can leave 0.0000001 on a fully paid account
  dues: { outstandingBalance: { gte: 0.005 } },
  jars: { jarsHeld: { gt: 0 } },
};

@Injectable()
export class MobileService {
  constructor(private readonly prisma: PrismaService) {}

  async findCustomers(q: QueryMobileCustomersDto, companyId: string) {
    const { filter = 'all', page = 1, limit = 30 } = q;
    // Everything except the filter, so the chip counts don't change when a chip is tapped
    const scope: Prisma.CustomerWhereInput = {
      companyId,
      status: { not: CustomerStatus.INACTIVE },
      ...this.searchWhere(q.search),
    };
    const countOf = (f: CustomerFilter) =>
      this.prisma.customer.count({ where: { AND: [scope, FILTERS[f]] } });

    const [rows, all, dues, jars] = await Promise.all([
      this.prisma.customer.findMany({
        where: { AND: [scope, FILTERS[filter]] },
        select: customerSelect,
        // Dues: biggest debt first. The id keeps pages stable when two rows are equal.
        orderBy: [
          ...(filter === 'dues'
            ? [{ outstandingBalance: 'desc' as const }]
            : []),
          { name: 'asc' },
          { id: 'asc' },
        ],
        skip: (page - 1) * limit,
        take: limit,
      }),
      countOf('all'),
      countOf('dues'),
      countOf('jars'),
    ]);

    const counts = { all, dues, jars };
    const total = counts[filter];
    return {
      data: rows.map(toCustomerView),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      counts,
    };
  }

  /** Everything that can be sold, at the usual prices (walk-in bills). */
  async getProducts(companyId: string) {
    const products = await this.sellable(companyId);
    return { products: products.map((p) => toProductView(p)) };
  }

  async getCustomerProducts(customerId: string, companyId: string) {
    const [customer, products] = await Promise.all([
      this.prisma.customer.findFirst({
        where: { id: customerId, companyId },
        select: { ...customerSelect, status: true },
      }),
      this.sellable(companyId),
    ]);
    if (!customer) throw new NotFoundException('Customer not found');
    if (customer.status === CustomerStatus.INACTIVE) {
      throw new BadRequestException('This customer is inactive');
    }

    const rates = await customerRates(
      this.prisma,
      companyId,
      customerId,
      products.map((p) => p.id),
    );

    return {
      customer: toCustomerView(customer),
      products: products.map((p) => toProductView(p, rates.get(p.id))),
    };
  }

  private sellable(companyId: string): Promise<ProductRow[]> {
    return this.prisma.product.findMany({
      where: {
        companyId,
        isSellable: true,
        status: { in: [ProductStatus.ACTIVE, ProductStatus.OUT_OF_STOCK] },
      },
      select: productSelect,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  }

  private searchWhere(text?: string): Prisma.CustomerWhereInput {
    const search = text?.trim();
    if (!search) return {};
    const contains = { contains: search, mode: 'insensitive' as const };
    const or: Prisma.CustomerWhereInput[] = [
      { name: contains },
      { landmark: contains },
      { city: contains },
    ];
    // "98765 43" must also find 9876543210
    if (/^[\d\s+-]+$/.test(search)) {
      or.push({ phone: { contains: search.replace(/[\s-]/g, '') } });
    }
    return { OR: or };
  }
}
