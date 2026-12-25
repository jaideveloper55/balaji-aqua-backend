/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { ROLES_KEY } from '../common/guards/roles.guard';
import { MobileController } from './mobile.controller';
import { MobileService } from './mobile.service';

const customer = {
  id: 'c1',
  name: 'Deva',
  phone: '9876543210',
  city: 'Chennai',
  landmark: null,
  outstandingBalance: 1020.0000001,
  jarsHeld: 3,
  status: 'ACTIVE',
};
const product = {
  id: 'p1',
  name: '300 ml',
  unit: 'BOX',
  basePrice: 12,
  stock: 20,
  reserved: 7,
  isJar: false,
};

function setup(over: Record<string, unknown> = {}) {
  const prisma = {
    customer: {
      findMany: jest.fn().mockResolvedValue([customer]),
      count: jest
        .fn()
        .mockResolvedValueOnce(65)
        .mockResolvedValueOnce(31)
        .mockResolvedValueOnce(4),
      findFirst: jest.fn().mockResolvedValue({ ...customer, ...over }),
    },
    product: { findMany: jest.fn().mockResolvedValue([product]) },
    customerPricing: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ productId: 'p1', customerPrice: 10 }]),
    },
  };
  return { prisma, service: new MobileService(prisma as any) };
}

describe('MobileService', () => {
  it('pages by the chosen filter and keeps every chip count', async () => {
    const { service, prisma } = setup();
    const res = await service.findCustomers({ filter: 'dues', page: 2 }, 'co1');
    expect(res.counts).toEqual({ all: 65, dues: 31, jars: 4 });
    expect(res.pagination).toEqual({
      page: 2,
      limit: 30,
      total: 31,
      totalPages: 2,
    });
    const args = prisma.customer.findMany.mock.calls[0][0];
    expect(args.skip).toBe(30);
    expect(args.orderBy[0]).toEqual({ outstandingBalance: 'desc' });
    expect(args.where.AND[0].companyId).toBe('co1');
    expect(res.data[0]).toEqual({
      id: 'c1',
      name: 'Deva',
      phone: '9876543210',
      area: 'Chennai',
      outstanding: 1020,
      jarsHeld: 3,
    });
  });

  it('finds a phone number typed with a space', async () => {
    const { service, prisma } = setup();
    await service.findCustomers({ search: '98765 43' }, 'co1');
    const { OR } = prisma.customer.findMany.mock.calls[0][0].where.AND[0];
    expect(OR).toContainEqual({ phone: { contains: '9876543' } });
  });

  it("uses the customer's own price and leaves out held stock", async () => {
    const { service } = setup();
    const res = await service.getCustomerProducts('c1', 'co1');
    expect(res.products[0]).toMatchObject({
      price: 12,
      unitPrice: 10,
      stock: 13,
    });
  });

  it('refuses unknown and inactive customers', async () => {
    const missing = setup();
    missing.prisma.customer.findFirst.mockResolvedValue(null);
    await expect(
      missing.service.getCustomerProducts('x', 'co1'),
    ).rejects.toThrow(NotFoundException);
    await expect(
      setup({ status: 'INACTIVE' }).service.getCustomerProducts('c1', 'co1'),
    ).rejects.toThrow(BadRequestException);
  });

  it('is open to delivery boys', () => {
    expect(Reflect.getMetadata(ROLES_KEY, MobileController)).toContain(
      Role.DELIVERY_BOY,
    );
  });
});
