import { ExecutionContext, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { BillingController } from '../src/billing/billing.controller';
import { BillingService } from '../src/billing/billing.service';
import { CartController } from '../src/billing/cart.controller';
import { CartService } from '../src/billing/cart.service';
import { CompanyScopeGuard } from '../src/common/guards/company-scope.guard';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { RolesGuard } from '../src/common/guards/roles.guard';
import { CustomersController } from '../src/customers/Customers.controller';
import { CustomersService } from '../src/customers/customers.service';
import { InventoryService } from '../src/inventory/Inventory.service';
import { NotificationService } from '../src/notifications/notification.service';
import { PrismaService } from '../src/prisma/prisma.service';

describe('Customer GSTIN on invoices', () => {
  const db = new PrismaClient();
  afterAll(() => db.$disconnect());

  it('normalizes customer writes and returns the current GSTIN on checkout and invoice reads', async () => {
    const rollback = new Error('Roll back test fixtures');
    await db
      .$transaction(
        async (tx) => {
          const company = await tx.company.create({
            data: { name: 'GSTIN test', type: 'WATER_PLANT' },
          });
          const user = await tx.user.create({
            data: {
              email: company.id + '@example.test',
              password: 'unused',
              firstName: 'Test',
              lastName: 'Cashier',
              companyId: company.id,
            },
          });
          const category = await tx.category.create({
            data: { name: 'Water', slug: 'water', companyId: company.id },
          });
          const product = await tx.product.create({
            data: {
              name: 'Water',
              sku: 'WATER',
              basePrice: 10,
              stock: 10,
              categoryId: category.id,
              companyId: company.id,
            },
          });
          // Service transactions join the outer rollback-only transaction.
          const client = Object.create(tx);
          client.$transaction = (
            run: (client: Prisma.TransactionClient) => unknown,
          ) => run(tx);
          const module = await Test.createTestingModule({
            controllers: [
              CustomersController,
              BillingController,
              CartController,
            ],
            providers: [
              CustomersService,
              BillingService,
              CartService,
              { provide: PrismaService, useValue: client },
              { provide: InventoryService, useValue: {} },
              { provide: NotificationService, useValue: {} },
            ],
          })
            .overrideGuard(JwtAuthGuard)
            .useValue({
              canActivate(ctx: ExecutionContext) {
                Object.assign(ctx.switchToHttp().getRequest(), {
                  user: { sub: user.id },
                  companyId: company.id,
                });
                return true;
              },
            })
            .overrideGuard(CompanyScopeGuard)
            .useValue({ canActivate: () => true })
            .overrideGuard(RolesGuard)
            .useValue({ canActivate: () => true })
            .compile();
          jest
            .spyOn(module.get(BillingService), 'notifyInvoiceStock')
            .mockImplementation(() => {});
          const app = module.createNestApplication();
          app.useGlobalPipes(
            new ValidationPipe({
              whitelist: true,
              forbidNonWhitelisted: true,
              transform: true,
              transformOptions: { enableImplicitConversion: true },
            }),
          );
          await app.init();
          try {
            const api = request(app.getHttpServer());
            const gstNumber = '33AABCU9603R1ZX';
            const body = {
              name: 'Test Customer',
              phone: '9876543210',
              type: 'RESIDENTIAL',
              deliveryFrequency: 'DAILY',
              paymentMode: 'CASH',
              addressLine1: '1 Main Road',
              city: 'Chennai',
              state: 'Tamil Nadu',
              pincode: '600001',
            };
            await api
              .post('/customers')
              .send({ ...body, gstNumber: 'invalid' })
              .expect(400);
            const noGst = await api.post('/customers').send(body).expect(201);
            expect(noGst.body.gstNumber).toBeNull();
            const created = await api
              .post('/customers')
              .send({
                ...body,
                phone: '9876543211',
                gstNumber: ' 33aabcu9603r1zx ',
              })
              .expect(201);
            expect(created.body.gstNumber).toBe(gstNumber);
            const customerPath = '/customers/' + created.body.id;
            for (const path of [customerPath, customerPath + '/detail']) {
              expect((await api.get(path).expect(200)).body.gstNumber).toBe(
                gstNumber,
              );
            }
            expect((await api.get('/customers').expect(200)).body.data).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ id: created.body.id, gstNumber }),
                expect.objectContaining({ id: noGst.body.id, gstNumber: null }),
              ]),
            );
            const checkout = async (customerId: string) => {
              await api
                .patch('/billing/cart/settings')
                .send({ customerId })
                .expect(200);
              await api
                .post('/billing/cart/items')
                .send({ productId: product.id, quantity: 1 })
                .expect(200);
              const response = await api
                .post('/billing/cart/checkout')
                .send({ paymentMode: 'CREDIT' })
                .expect(201);
              return response.body.invoice;
            };
            expect(
              (await checkout(noGst.body.id)).customer.gstNumber,
            ).toBeNull();
            const invoice = await checkout(created.body.id);
            expect(invoice.customer).toMatchObject({
              id: created.body.id,
              customerCode: created.body.customerCode,
              name: body.name,
              phone: '9876543211',
              type: body.type,
              gstNumber,
            });
            for (const [input, expected] of [
              [' 22aaaaa0000a1z5 ', '22AAAAA0000A1Z5'],
              ['   ', null],
            ]) {
              const updated = await api
                .patch(customerPath)
                .send({ gstNumber: input })
                .expect(200);
              expect(updated.body.gstNumber).toBe(expected);
              const detail = await api
                .get('/billing/invoices/' + invoice.id)
                .expect(200);
              expect(detail.body.customer.gstNumber).toBe(expected);
              const list = await api.get('/billing/invoices').expect(200);
              expect(list.body.data).toContainEqual(
                expect.objectContaining({
                  id: invoice.id,
                  customer: expect.objectContaining({ gstNumber: expected }),
                }),
              );
            }
          } finally {
            await app.close();
          }
          throw rollback;
        },
        { timeout: 30000 },
      )
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
  }, 35000);
});
