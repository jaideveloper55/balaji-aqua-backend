import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { CreateEventOrderDto } from './dto/create-event-order.dto';
import {
  EventOrderStatus,
  EventPaymentStatus,
  InvoiceStatus,
  MovementSource,
  MovementType,
  PaymentMode,
  Prisma,
} from '@prisma/client';
import {
  generateEventNumber,
  generateEventPaymentNumber,
} from './helpers/event-number.helper';
import { QueryEventOrdersDto } from './dto/query-event-orders.dto';
import { UpdateEventOrderDto } from './dto/update-event-order.dto';
import { RecordEventPaymentDto } from './dto/record-payment.dto';
import { CancelEventOrderDto } from './dto/cancel-event-order.dto';
import { BillingService } from '../billing/billing.service'; // adjust path if needed
import { companyGstRate } from '../billing/company-gst';
import { rebuildCustomerLedger } from '../billing/customer-ledger';

@Injectable()
export class EventOrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
  ) {}

  private async checkCustomer(companyId: string, customerId?: string) {
    if (customerId == null) return;
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, companyId },
      select: { id: true },
    });
    if (!customer)
      throw new NotFoundException('Customer not found in this company');
  }

  //  CREATE EVENT ORDER

  async create(dto: CreateEventOrderDto, companyId: string, userId: string) {
    await this.checkCustomer(companyId, dto.customerId);
    const productIds = dto.items.map((i) => i.productId);
    const products = await this.prisma.product.findMany({
      where: {
        id: { in: productIds },
        companyId,
      },
    });

    if (products.length !== productIds.length) {
      throw new BadRequestException(
        'One or more products not found or do not belong to your company',
      );
    }

    const productMap = new Map(products.map((p) => [p.id, p]));

    // Check stock availability
    for (const item of dto.items) {
      const product = productMap.get(item.productId)!;
      const availableStock = product.stock - product.reserved;
      if (availableStock < item.quantity) {
        throw new BadRequestException(
          `Insufficient stock for ${product.name}. Available: ${availableStock}, Requested: ${item.quantity}`,
        );
      }
    }

    let subtotal = 0;
    const itemsData = await Promise.all(
      dto.items.map(async (item) => {
        const product = productMap.get(item.productId)!;
        // Resolve customer pricing on the server so event orders use the same
        // active special price as POS. The billing lookup falls back to basePrice.
        const unitPrice = dto.customerId
          ? await this.billing.getCustomerPrice(
              dto.customerId,
              item.productId,
              companyId,
            )
          : item.unitPrice;
        const lineTotal = item.quantity * unitPrice;
        subtotal += lineTotal;
        return {
          productId: item.productId,
          productName: product.name,
          sku: product.sku,
          unit: product.unit,
          quantity: item.quantity,
          unitPrice,
          lineTotal,
          companyId,
        };
      }),
    );
    const discount = dto.discount ?? 0;
    const taxableAmount = subtotal - discount;
    const gstRate = await companyGstRate(this.prisma, companyId);

    let cgst = 0;
    let sgst = 0;
    if (dto.gstEnabled) {
      cgst = +((taxableAmount * gstRate) / 200).toFixed(2);
      sgst = cgst;
    }

    const totalAmount = +(taxableAmount + cgst + sgst).toFixed(2);
    const advancePaid = dto.advancePaid ?? 0;
    const securityDeposit = dto.securityDeposit ?? 0;

    // Rule 1: the advance can never be more than the order total.
    if (advancePaid > totalAmount) {
      throw new BadRequestException(
        `Advance (₹${advancePaid}) cannot be more than the order total (₹${totalAmount})`,
      );
    }

    const advanceMode = dto.advancePaymentMode ?? PaymentMode.CASH;
    const advanceRef = dto.advanceReferenceId?.trim();

    // Rule 3: UPI / bank money needs a reference for bank-statement matching.
    if (advancePaid > 0 && advanceMode !== PaymentMode.CASH && !advanceRef) {
      throw new BadRequestException(
        'Reference number is required for UPI / bank transfer payments',
      );
    }

    const balanceDue = +(totalAmount - advancePaid).toFixed(2);

    let paymentStatus: EventPaymentStatus = EventPaymentStatus.UNPAID;
    if (advancePaid > 0 && advancePaid < totalAmount) {
      paymentStatus = EventPaymentStatus.PARTIAL;
    } else if (advancePaid >= totalAmount) {
      paymentStatus = EventPaymentStatus.PAID;
    }

    const eventNumber = await generateEventNumber(this.prisma, companyId);

    // TRANSACTION

    const eventOrder = await this.prisma.$transaction(async (tx) => {
      const created = await tx.eventOrder.create({
        data: {
          eventNumber,
          eventName: dto.eventName,
          eventType: dto.eventType,
          expectedGuests: dto.expectedGuests,
          eventDate: new Date(dto.eventDate),
          deliveryTime: dto.deliveryTime,
          pickupTime: dto.pickupTime,
          customerId: dto.customerId,
          customerName: dto.customerName,
          customerPhone: dto.customerPhone,
          venueName: dto.venueName,
          venueAddress: dto.venueAddress,
          venueCity: dto.venueCity,
          venuePincode: dto.venuePincode,
          onSiteContactName: dto.onSiteContactName,
          onSiteContactPhone: dto.onSiteContactPhone,
          subtotal,
          discount,
          gstEnabled: dto.gstEnabled ?? false,
          gstRate,
          cgst,
          sgst,
          totalAmount,
          advancePaid,
          securityDeposit,
          balanceDue,
          status: EventOrderStatus.CONFIRMED,
          reservationReleased: false,
          paymentStatus,
          notes: dto.notes,
          companyId,
          createdById: userId,
          items: { create: itemsData },
        },
        include: { items: true },
      });

      for (const item of dto.items) {
        const product = productMap.get(item.productId)!;
        const { count } = await tx.product.updateMany({
          where: {
            id: product.id,
            companyId,
            stock: product.stock,
            reserved: product.reserved,
          },
          data: { reserved: { increment: item.quantity } },
        });
        if (!count)
          throw new BadRequestException(
            `Stock changed for "${product.name}". Refresh and retry.`,
          );
      }

      // Invoice for the Billing module (no stock movement)
      await this.billing.createEventInvoice(tx, {
        companyId,
        userId,
        eventOrderId: created.id,
        eventNumber,
        eventName: dto.eventName,
        eventDate: new Date(dto.eventDate),
        customerId: dto.customerId,
        customerName: dto.customerName,
        customerPhone: dto.customerPhone,
        items: itemsData,
        taxableAmount,
        discount,
        gstEnabled: dto.gstEnabled ?? false,
        gstRate,
        cgst,
        sgst,
        totalAmount,
      });

      if (advancePaid > 0) {
        const paymentNumber = await generateEventPaymentNumber(tx, companyId);
        await tx.eventOrderPayment.create({
          data: {
            paymentNumber,
            eventOrderId: created.id,
            amount: advancePaid,
            paymentMode: advanceMode,
            referenceId:
              advanceMode === PaymentMode.CASH ? undefined : advanceRef,
            notes: 'Advance payment at event creation',
            companyId,
            createdById: userId,
          },
        });

        // Same advance shows in Billing → Payments
        await this.billing.applyEventPayment(tx, {
          companyId,
          userId,
          eventOrderId: created.id,
          amount: advancePaid,
          paymentMode: advanceMode,
          referenceId:
            advanceMode === PaymentMode.CASH ? undefined : advanceRef,
          notes: `Advance for event ${eventNumber}`,
        });
      }

      return created;
    });

    return eventOrder;
  }

  //  LIST EVENT ORDERS
  async findAll(query: QueryEventOrdersDto, companyId: string) {
    const {
      search,
      type,
      status,
      dateFrom,
      dateTo,
      page = 1,
      limit = 20,
    } = query;

    const where: Prisma.EventOrderWhereInput = {
      companyId,
    };

    if (type) where.eventType = type;
    if (status) where.status = status;

    if (dateFrom || dateTo) {
      where.eventDate = {};
      if (dateFrom) where.eventDate.gte = new Date(dateFrom);
      if (dateTo) where.eventDate.lte = new Date(dateTo);
    }

    if (search) {
      where.OR = [
        { eventNumber: { contains: search, mode: 'insensitive' } },
        { eventName: { contains: search, mode: 'insensitive' } },
        { customerName: { contains: search, mode: 'insensitive' } },
        { venueName: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [total, data] = await Promise.all([
      this.prisma.eventOrder.count({ where }),
      this.prisma.eventOrder.findMany({
        where,
        include: {
          items: {
            select: {
              id: true,
              productId: true,
              productName: true,
              quantity: true,
              unitPrice: true,
            },
          },
          _count: { select: { items: true, payments: true } },
        },
        orderBy: { eventDate: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      data,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  //  DASHBOARD STATS

  async getStats(companyId: string) {
    const now = new Date();

    const [totalEvents, upcomingEvents, revenueAgg, duesAgg] =
      await Promise.all([
        this.prisma.eventOrder.count({
          where: {
            companyId,
            status: { not: EventOrderStatus.CANCELLED },
          },
        }),

        this.prisma.eventOrder.count({
          where: {
            companyId,
            eventDate: { gte: now },
            status: {
              notIn: [EventOrderStatus.CANCELLED, EventOrderStatus.COMPLETED],
            },
          },
        }),

        this.prisma.eventOrder.aggregate({
          where: {
            companyId,
            status: { not: EventOrderStatus.CANCELLED },
          },
          _sum: { totalAmount: true },
        }),

        this.prisma.eventOrder.aggregate({
          where: {
            companyId,
            status: { not: EventOrderStatus.CANCELLED },
            balanceDue: { gt: 0 },
          },
          _sum: { balanceDue: true },
        }),
      ]);

    return {
      totalEvents,
      upcomingEvents,
      totalRevenue: revenueAgg._sum.totalAmount ?? 0,
      pendingDues: duesAgg._sum.balanceDue ?? 0,
    };
  }

  //  GET ONE EVENT ORDER

  async findOne(id: string, companyId: string) {
    const eventOrder = await this.prisma.eventOrder.findFirst({
      where: {
        id,
        companyId,
      },
      include: {
        items: true,
        payments: {
          orderBy: { createdAt: 'desc' },
          include: {
            createdBy: {
              select: { id: true, firstName: true, lastName: true },
            },
          },
        },
        customer: {
          select: { id: true, name: true, phone: true, email: true },
        },
        createdBy: { select: { id: true, firstName: true, lastName: true } },
      },
    });

    if (!eventOrder) {
      throw new NotFoundException(`Event order with ID ${id} not found`);
    }

    return eventOrder;
  }

  //  UPDATE EVENT ORDER
  async update(id: string, dto: UpdateEventOrderDto, companyId: string) {
    await this.checkCustomer(companyId, dto.customerId);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM event_orders WHERE id = ${id} AND "companyId" = ${companyId} FOR UPDATE`;
      const existing = await tx.eventOrder.findFirst({
        where: { id, companyId },
      });
      if (!existing) throw new NotFoundException(`Event order ${id} not found`);

      if (
        existing.status === EventOrderStatus.CANCELLED ||
        existing.status === EventOrderStatus.COMPLETED
      ) {
        throw new BadRequestException(
          `Cannot update event in ${existing.status} status`,
        );
      }

      const pricingChanged = dto.gstEnabled != null || dto.discount != null;
      const pricing: Prisma.EventOrderUncheckedUpdateInput = {};
      if (pricingChanged) {
        const discount = dto.discount ?? existing.discount;
        const gstEnabled = dto.gstEnabled ?? existing.gstEnabled;
        if (discount > existing.subtotal) {
          throw new BadRequestException('Discount cannot exceed the subtotal');
        }
        const taxableAmount = existing.subtotal - discount;
        const cgst = gstEnabled
          ? +((taxableAmount * existing.gstRate) / 200).toFixed(2)
          : 0;
        const sgst = cgst;
        const totalAmount = +(taxableAmount + cgst + sgst).toFixed(2);
        // Preserve money already received. A negative balance records an
        // overpayment after a pricing edit; it does not issue a refund.
        const balanceDue = +(totalAmount - existing.advancePaid).toFixed(2);
        Object.assign(pricing, {
          discount,
          gstEnabled,
          cgst,
          sgst,
          totalAmount,
          balanceDue,
          paymentStatus:
            balanceDue <= 0
              ? EventPaymentStatus.PAID
              : existing.advancePaid > 0
                ? EventPaymentStatus.PARTIAL
                : EventPaymentStatus.UNPAID,
        });

        await tx.$queryRaw`SELECT id FROM invoices WHERE "eventOrderId" = ${id} AND "companyId" = ${companyId} FOR UPDATE`;
        const invoice = await tx.invoice.findFirst({
          where: { eventOrderId: id, companyId },
        });
        if (invoice && invoice.status !== InvoiceStatus.CANCELLED) {
          await tx.invoice.update({
            where: { id: invoice.id },
            data: {
              subtotal: taxableAmount,
              gstEnabled,
              gstRate: gstEnabled ? existing.gstRate : 0,
              cgst,
              sgst,
              totalAmount,
              balanceDue: +(totalAmount - invoice.paidAmount).toFixed(2),
              status:
                totalAmount <= invoice.paidAmount
                  ? InvoiceStatus.PAID
                  : invoice.paidAmount > 0
                    ? InvoiceStatus.PARTIAL
                    : InvoiceStatus.CONFIRMED,
            },
          });
          if (invoice.customerId) {
            const customer = await tx.customer.update({
              where: { id: invoice.customerId },
              data: {
                outstandingBalance: {
                  increment: +(totalAmount - invoice.totalAmount).toFixed(2),
                },
              },
              select: { outstandingBalance: true },
            });
            await tx.customerLedger.updateMany({
              where: {
                companyId,
                customerId: invoice.customerId,
                entryType: 'INVOICE',
                referenceNo: invoice.invoiceNumber,
              },
              data: { debitAmount: totalAmount, cgst, sgst },
            });
            await rebuildCustomerLedger(
              tx,
              companyId,
              invoice.customerId,
              customer.outstandingBalance,
            );
          }
        }
      }
      return tx.eventOrder.update({
        where: { id },
        data: {
          ...dto,
          ...pricing,
          gstRate: existing.gstRate,
          eventDate: dto.eventDate ? new Date(dto.eventDate) : undefined,
        },
      });
    });
  }

  //  UPDATE STATUS

  // Lock the order before reading its reservation flag. Delivery, cancellation
  // and deletion must not each consume the same reservation.
  private async lockOrder(
    tx: Prisma.TransactionClient,
    id: string,
    companyId: string,
  ) {
    await tx.$queryRaw`SELECT id FROM event_orders WHERE id = ${id} AND "companyId" = ${companyId} FOR UPDATE`;
    const event = await tx.eventOrder.findFirst({
      where: { id, companyId },
      include: { items: true, _count: { select: { payments: true } } },
    });
    if (!event) throw new NotFoundException(`Event order ${id} not found`);
    if (
      !event.reservationReleased &&
      (event.status === EventOrderStatus.DELIVERED ||
        event.status === EventOrderStatus.COMPLETED)
    ) {
      throw new BadRequestException(
        'Previously fulfilled order has an unreconciled reservation.',
      );
    }
    return event;
  }

  private async releaseItems(
    tx: Prisma.TransactionClient,
    companyId: string,
    items: { productId: string; productName: string; quantity: number }[],
  ) {
    for (const item of items) {
      const { count } = await tx.product.updateMany({
        where: {
          id: item.productId,
          companyId,
          reserved: { gte: item.quantity },
        },
        data: { reserved: { decrement: item.quantity } },
      });
      if (!count)
        throw new BadRequestException(
          `Reservation mismatch for "${item.productName}".`,
        );
    }
  }

  async updateStatus(
    id: string,
    newStatus: EventOrderStatus,
    companyId: string,
    userId: string,
  ) {
    if (newStatus === EventOrderStatus.CANCELLED) {
      throw new BadRequestException(
        'Use the cancellation endpoint to release reserved stock.',
      );
    }
    return this.prisma.$transaction(async (tx) => {
      const existing = await this.lockOrder(tx, id, companyId);
      if (existing.status === EventOrderStatus.CANCELLED) {
        throw new BadRequestException(
          'Cannot change status of a cancelled event',
        );
      }
      const fulfilled =
        newStatus === EventOrderStatus.DELIVERED ||
        newStatus === EventOrderStatus.COMPLETED;
      if (fulfilled && !existing.reservationReleased) {
        for (const item of existing.items) {
          const [updatedProduct] = await tx.product.updateManyAndReturn({
            where: {
              id: item.productId,
              companyId,
              stock: { gte: item.quantity },
              reserved: { gte: item.quantity },
            },
            data: {
              stock: { decrement: item.quantity },
              reserved: { decrement: item.quantity },
            },
            select: { stock: true },
          });
          if (!updatedProduct) {
            throw new BadRequestException(
              `Cannot deliver "${item.productName}": need ${item.quantity} units both on hand and reserved.`,
            );
          }

          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              productName: item.productName,
              sku: item.sku,
              unit: item.unit,
              type: MovementType.STOCK_OUT,
              source: MovementSource.DELIVERY,
              quantity: -item.quantity,
              balanceAfter: updatedProduct.stock,
              referenceId: existing.eventNumber,
              remarks: `${
                newStatus === EventOrderStatus.COMPLETED
                  ? 'Completed'
                  : 'Delivered'
              } for event: ${existing.eventName}`,
              createdById: userId,
              companyId,
            },
          });
        }
      }
      return tx.eventOrder.update({
        where: { id },
        data: {
          status: newStatus,
          reservationReleased: fulfilled || existing.reservationReleased,
        },
      });
    });
  }

  //  CANCEL EVENT ORDER

  async cancel(
    id: string,
    dto: CancelEventOrderDto,
    companyId: string,
    userId: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const existing = await this.lockOrder(tx, id, companyId);
      if (existing.status === EventOrderStatus.CANCELLED)
        throw new BadRequestException('Event is already cancelled');
      if (existing.status === EventOrderStatus.COMPLETED)
        throw new BadRequestException('Cannot cancel a completed event');
      // 1. Release reserved stock ONLY if not yet delivered
      if (!existing.reservationReleased) {
        await this.releaseItems(tx, companyId, existing.items);
      }

      // 2. Cancel the linked invoice (no stock change)
      await this.billing.removeEventInvoice(tx, companyId, id, 'CANCEL');

      // 3. Update event with cancellation info
      return tx.eventOrder.update({
        where: { id },
        data: {
          status: EventOrderStatus.CANCELLED,
          reservationReleased: true,
          cancellationReason: dto.reason,
          cancellationNote: dto.note,
          cancelledAt: new Date(),
          cancelledById: userId,
        },
      });
    });
  }

  //  RECORD ADDITIONAL PAYMENT
  async recordPayment(
    id: string,
    dto: RecordEventPaymentDto,
    companyId: string,
    userId: string,
  ) {
    const reference = dto.referenceId?.trim();
    if (dto.paymentMode !== PaymentMode.CASH && !reference) {
      throw new BadRequestException(
        'Reference number is required for UPI / bank transfer payments',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      // Lock the order first so a concurrent pricing edit cannot change the
      // total between this read and the balance written below.
      await tx.$queryRaw`SELECT id FROM event_orders WHERE id = ${id} AND "companyId" = ${companyId} FOR UPDATE`;
      const existing = await tx.eventOrder.findFirst({
        where: { id, companyId },
      });
      if (!existing) throw new NotFoundException(`Event order ${id} not found`);

      if (existing.status === EventOrderStatus.CANCELLED) {
        throw new BadRequestException(
          'Cannot record payment on a cancelled event',
        );
      }

      if (dto.amount > existing.balanceDue) {
        throw new BadRequestException(
          `Payment amount (${dto.amount}) exceeds balance due (${existing.balanceDue})`,
        );
      }

      // 1. Create the payment record
      const paymentNumber = await generateEventPaymentNumber(tx, companyId);
      const payment = await tx.eventOrderPayment.create({
        data: {
          paymentNumber,
          eventOrderId: id,
          amount: dto.amount,
          paymentMode: dto.paymentMode,
          referenceId:
            dto.paymentMode === PaymentMode.CASH ? undefined : reference,
          notes: dto.notes,
          companyId,
          createdById: userId,
        },
      });

      // 2. Mirror into Billing → Payments
      await this.billing.applyEventPayment(tx, {
        companyId,
        userId,
        eventOrderId: id,
        amount: dto.amount,
        paymentMode: dto.paymentMode,
        referenceId:
          dto.paymentMode === PaymentMode.CASH ? undefined : reference,
        notes: dto.notes,
      });

      // 3. Update the event totals
      const newAdvancePaid = +(existing.advancePaid + dto.amount).toFixed(2);
      const newBalanceDue = +(existing.totalAmount - newAdvancePaid).toFixed(2);
      const newPaymentStatus: EventPaymentStatus =
        newBalanceDue <= 0
          ? EventPaymentStatus.PAID
          : EventPaymentStatus.PARTIAL;

      await tx.eventOrder.update({
        where: { id },
        data: {
          advancePaid: newAdvancePaid,
          balanceDue: newBalanceDue,
          paymentStatus: newPaymentStatus,
        },
      });

      return payment;
    });
  }

  async deleteEventOrder(id: string, companyId: string, _userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const event = await this.lockOrder(tx, id, companyId);
      const needsReservationRelease = !event.reservationReleased;
      if (needsReservationRelease) {
        await this.releaseItems(tx, companyId, event.items);
      }

      // Remove the linked invoice and its payments (no stock change)
      await this.billing.removeEventInvoice(tx, companyId, event.id, 'DELETE');

      await tx.eventOrderPayment.deleteMany({
        where: { eventOrderId: event.id },
      });
      await tx.eventOrder.delete({ where: { id: event.id } });

      return {
        success: true,
        message: `Event ${event.eventNumber} deleted.`,
        refundedEventPayments: event._count.payments,
        releasedReservedStock: needsReservationRelease,
      };
    });
  }
}
