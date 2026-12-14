import { PrismaClient, Prisma } from '@prisma/client';
import { EventOrdersService } from '../src/event-orders/event-orders.service';
import { BillingService } from '../src/billing/billing.service';

describe('Event delivery stock', () => {
  const db = new PrismaClient();
  afterAll(() => db.$disconnect());

  it('rejects delivery of 100 from 4, then delivers once after replenishment', async () => {
    const rollback = new Error('Roll back stock fixtures');
    await db.$transaction(async (tx) => {
      const company = await tx.company.create({ data: { name: 'Stock test', type: 'WATER_PLANT' } });
      const companyId = company.id;
      const user = await tx.user.create({ data: {
        email: companyId + '@example.test', password: 'unused', firstName: 'Test', lastName: 'Operator', companyId,
      } });
      const category = await tx.category.create({ data: { name: 'Water', slug: 'water', companyId } });
      const product = await tx.product.create({ data: {
        name: '300 ml', sku: 'WATER', basePrice: 10, stock: 4, reserved: 100, companyId, categoryId: category.id,
      } });
      const order = await tx.eventOrder.create({ data: {
        companyId, createdById: user.id, eventNumber: 'TEST-1', eventName: 'Test',
        eventType: 'OTHER', expectedGuests: 10, eventDate: new Date(), deliveryTime: '12:00',
        customerName: 'Test', customerPhone: '9876543210', venueName: 'Hall',
        venueAddress: 'Main Road', venueCity: 'Chennai', status: 'CONFIRMED',
        items: { create: { productId: product.id, productName: product.name, sku: product.sku,
          unit: 'BOX', quantity: 100, unitPrice: 10, lineTotal: 1000, companyId } },
      } });
      const client = Object.create(tx);
      client.$transaction = (run: (client: Prisma.TransactionClient) => unknown) => run(tx);
      const service = new EventOrdersService(client, {} as BillingService);
      const deliver = () => service.updateStatus(order.id, 'DELIVERED', companyId, user.id);
      const where = { id: product.id };
      await expect(deliver()).rejects.toThrow('Cannot deliver');
      expect(await tx.product.findUniqueOrThrow({ where })).toMatchObject({ stock: 4, reserved: 100 });
      expect(await tx.eventOrder.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
        status: 'CONFIRMED', reservationReleased: false,
      });
      expect(await tx.stockMovement.count({ where: { companyId } })).toBe(0);
      await tx.product.update({ where, data: { stock: 100 } });
      await deliver();
      await deliver();
      await service.updateStatus(order.id, 'COMPLETED', companyId, user.id);
      expect(await tx.product.findUniqueOrThrow({ where })).toMatchObject({ stock: 0, reserved: 0 });
      expect(await tx.stockMovement.findMany({ where: { companyId } })).toEqual([
        expect.objectContaining({ quantity: -100, balanceAfter: 0 }),
      ]);
      throw rollback;
    }).catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
  });
});
