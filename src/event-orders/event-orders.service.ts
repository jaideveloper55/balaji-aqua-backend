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
    if (!customer) throw new NotFoundException('Customer not found in this company');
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
    const itemsData = await Promise.all(dto.items.map(async (item) => {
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
    }));
    const discount = dto.discount ?? 0;
    const taxableAmount = subtotal - discount;

    let cgst = 0;
    let sgst = 0;
    if (dto.gstEnabled) {
      cgst = +(taxableAmount * 0.09).toFixed(2);
      sgst = +(taxableAmount * 0.09).toFixed(2);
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
          gstRate: 18,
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
        await tx.product.update({
          where: { id: item.productId },
          data: { reserved: { increment: item.quantity } },
        });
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
    const existing = await this.prisma.eventOrder.findFirst({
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

    await this.checkCustomer(companyId, dto.customerId);
    return this.prisma.eventOrder.update({
      where: { id },
      data: {
        ...dto,

        eventDate: dto.eventDate ? new Date(dto.eventDate) : undefined,
      },
    });
  }

  //  UPDATE STATUS

  async updateStatus(
    id: string,
    newStatus: EventOrderStatus,
    companyId: string,
    userId: string,
  ) {
    const existing = await this.prisma.eventOrder.findFirst({
      where: { id, companyId },
      include: { items: true },
    });
    if (!existing) throw new NotFoundException(`Event order ${id} not found`);

    if (existing.status === EventOrderStatus.CANCELLED) {
      throw new BadRequestException(
        'Cannot change status of a cancelled event',
      );
    }

    const FULFILLED_STATUSES: EventOrderStatus[] = [
      EventOrderStatus.DELIVERED,
      EventOrderStatus.COMPLETED,
    ];

    const isBecomingFulfilled = FULFILLED_STATUSES.includes(newStatus);

    if (isBecomingFulfilled && !existing.reservationReleased) {
      return this.prisma.$transaction(async (tx) => {
        for (const item of existing.items) {
          const updatedProduct = await tx.product.update({
            where: { id: item.productId },
            data: {
              stock: { decrement: item.quantity },
              reserved: { decrement: item.quantity },
            },
          });

          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              productName: item.productName,
              sku: item.sku,
              unit: item.unit,
              type: MovementType.STOCK_OUT,
              source: MovementSource.DELIVERY,
              quantity: item.quantity,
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

        return tx.eventOrder.update({
          where: { id },
          data: { status: newStatus, reservationReleased: true },
        });
      });
    }

    return this.prisma.eventOrder.update({
      where: { id },
      data: { status: newStatus },
    });
  }

  //  CANCEL EVENT ORDER

  async cancel(
    id: string,
    dto: CancelEventOrderDto,
    companyId: string,
    userId: string,
  ) {
    const existing = await this.prisma.eventOrder.findFirst({
      where: { id, companyId },
      include: { items: true },
    });
    if (!existing) throw new NotFoundException(`Event order ${id} not found`);

    if (existing.status === EventOrderStatus.CANCELLED) {
      throw new BadRequestException('Event is already cancelled');
    }
    if (existing.status === EventOrderStatus.COMPLETED) {
      throw new BadRequestException('Cannot cancel a completed event');
    }

    return this.prisma.$transaction(async (tx) => {
      // 1. Release reserved stock ONLY if not yet delivered
      if (!existing.reservationReleased) {
        for (const item of existing.items) {
          await tx.product.update({
            where: { id: item.productId },
            data: { reserved: { decrement: item.quantity } },
          });
        }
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
    const existing = await this.prisma.eventOrder.findFirst({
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

    const reference = dto.referenceId?.trim();
    if (dto.paymentMode !== PaymentMode.CASH && !reference) {
      throw new BadRequestException(
        'Reference number is required for UPI / bank transfer payments',
      );
    }

    return this.prisma.$transaction(async (tx) => {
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
    const event = await this.prisma.eventOrder.findFirst({
      where: { id, companyId },
      include: { items: true, payments: true },
    });
    if (!event) throw new NotFoundException('Event order not found');

    const needsReservationRelease = !event.reservationReleased;

    return this.prisma.$transaction(async (tx) => {
      if (needsReservationRelease) {
        for (const item of event.items) {
          await tx.product.update({
            where: { id: item.productId },
            data: { reserved: { decrement: item.quantity } },
          });
        }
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
        refundedEventPayments: event.payments.length,
        releasedReservedStock: needsReservationRelease,
      };
    });
  }
}
