import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';

import {
  AddToCartDto,
  UpdateCartItemDto,
  UpdateCartSettingsDto,
  CheckoutCartDto,
} from './dto/cart.dto';

import { BillingService } from './billing.service';
import { companyGstRate } from './company-gst';

import {
  InvoiceType,
  InvoiceStatus,
  PaymentMode,
  Prisma,
} from '@prisma/client';
import { resolveInvoiceDate } from './invoice-date';
import {
  formatBillingDate,
  resolveBillingDateRange,
} from './billing-date-range';
import {
  createDatedLedgerEntry,
  extraPaymentDescription,
  getCustomerBalanceAt,
} from './customer-ledger';

@Injectable()
export class CartService {
  constructor(
    private readonly prisma: PrismaService,

    private readonly billingService: BillingService,
  ) {}

  // HELPER: Recalculate Cart Totals

  private calculateCartTotals(
    items: Array<{ quantity: number; unitPrice: number }>,

    gstEnabled: boolean,

    gstRate: number,

    discount: number,
  ) {
    const subtotal = items.reduce(
      (sum, item) => sum + item.quantity * item.unitPrice,

      0,
    );

    // Drop floating-point noise so the bill rounds the same way as the cart.
    const afterDiscount = Number(Math.max(0, subtotal - discount).toFixed(6));

    const totalTax = gstEnabled ? (afterDiscount * gstRate) / 100 : 0;

    const cgst = totalTax / 2;

    const sgst = totalTax / 2;

    const totalAmount = afterDiscount + totalTax;

    return {
      subtotal: parseFloat(subtotal.toFixed(2)),

      cgst: parseFloat(cgst.toFixed(2)),

      sgst: parseFloat(sgst.toFixed(2)),

      totalAmount: parseFloat(totalAmount.toFixed(2)),
    };
  }

  // Share the cart discount over the lines by value, exact to the paisa. GST is
  // then charged on the discounted amount, so the bill equals the cart total.
  private shareDiscount(
    items: Array<{ quantity: number; unitPrice: number }>,
    discount: number,
  ): number[] {
    const values = items.map((item) => item.quantity * item.unitPrice);
    const subtotal = values.reduce((sum, value) => sum + value, 0);
    if (discount <= 0 || subtotal <= 0) return values.map(() => 0);

    const discountCents = Math.round(Math.min(discount, subtotal) * 100);
    let running = 0;
    let shared = 0;
    return values.map((value) => {
      running += value;
      const upToHere = Math.round((discountCents * running) / subtotal);
      const share = (upToHere - shared) / 100;
      shared = upToHere;
      return share;
    });
  }

  // HELPER: Generate Payment Number

  private async generatePaymentNumber(
    companyId: string,
    paymentDate = new Date(),
    client: Prisma.TransactionClient = this.prisma,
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

  // HELPER: Get or Create Cart

  private async getOrCreateCart(
    userId: string,
    companyId: string,
    client: Prisma.TransactionClient = this.prisma,
  ) {
    let cart = await client.cart.findUnique({
      where: { userId_companyId: { userId, companyId } },

      include: {
        items: {
          include: {
            product: {
              select: {
                id: true,

                name: true,

                sku: true,

                unit: true,

                stock: true,
                reserved: true,

                basePrice: true,
              },
            },
          },

          orderBy: { createdAt: 'asc' },
        },

        customer: {
          select: {
            id: true,

            name: true,

            phone: true,

            outstandingBalance: true,
          },
        },
      },
    });

    if (!cart) {
      cart = await client.cart.create({
        data: { userId, companyId, gstRate: await companyGstRate(client, companyId) },

        include: {
          items: { include: { product: true } },

          customer: true,
        },
      });
    }

    return cart;
  }

  // GET CART

  async getCart(userId: string, companyId: string) {
    const cart = await this.getOrCreateCart(userId, companyId);

    const reconciledCart = await this.reconcilePrices(cart, companyId);

    const itemCount = reconciledCart.items.reduce(
      (sum, item) => sum + item.quantity,

      0,
    );

    return { ...reconciledCart, itemCount };
  }

  private async reconcilePrices(cart: any, companyId: string) {
    let changed = false;

    const updatedItems: any[] = [];

    for (const item of cart.items) {
      if (item.isCustomPrice) {
        updatedItems.push(item);

        continue;
      }

      const correctPrice = cart.customerId
        ? await this.billingService.getCustomerPrice(
            cart.customerId,

            item.productId,

            companyId,
          )
        : item.product.basePrice;

      if (Math.abs(correctPrice - item.unitPrice) > 0.001) {
        changed = true;

        const newLineTotal = item.quantity * correctPrice;

        await this.prisma.cartItem.update({
          where: { id: item.id },

          data: { unitPrice: correctPrice, lineTotal: newLineTotal },
        });

        updatedItems.push({
          ...item,

          unitPrice: correctPrice,

          lineTotal: newLineTotal,
        });
      } else {
        updatedItems.push(item);
      }
    }

    if (!changed) return cart;

    const totals = this.calculateCartTotals(
      updatedItems,

      cart.gstEnabled,

      cart.gstRate,

      cart.discount,
    );

    await this.prisma.cart.update({ where: { id: cart.id }, data: totals });

    return { ...cart, ...totals, items: updatedItems };
  }

  // ADD ITEM TO CART

  async addItem(dto: AddToCartDto, userId: string, companyId: string) {
    const product = await this.prisma.product.findFirst({
      where: { id: dto.productId, companyId, status: 'ACTIVE' },
    });

    if (!product) throw new NotFoundException('Product not found or inactive');

    const available = Math.max(0, product.stock - product.reserved);
    if (available < dto.quantity) {
      throw new BadRequestException(
        `Insufficient stock. Available: ${available}`,
      );
    }

    const cart = await this.getOrCreateCart(userId, companyId);

    const defaultPrice = cart.customerId
      ? await this.billingService.getCustomerPrice(
          cart.customerId,

          dto.productId,

          companyId,
        )
      : product.basePrice;

    // Only counts as an override when the caller explicitly sends it.

    // "Not sent" (undefined) always falls through to customer/base price —

    // this is what makes it safe for the normal add-to-cart click.

    const isOverride = dto.unitPrice !== undefined;

    const effectivePrice = dto.unitPrice ?? defaultPrice;

    const existingItem = cart.items.find((i) => i.productId === dto.productId);

    await this.prisma.$transaction(async (tx) => {
      if (existingItem) {
        const newQty = existingItem.quantity + dto.quantity;

        if (newQty > available) {
          throw new BadRequestException(
            `Cannot add ${dto.quantity} more. Stock available: ${available}, already in cart: ${existingItem.quantity}`,
          );
        }

        const priceToUse = isOverride
          ? effectivePrice
          : existingItem.isCustomPrice
            ? existingItem.unitPrice
            : effectivePrice;

        const staysCustom = isOverride || existingItem.isCustomPrice;

        await tx.cartItem.update({
          where: { id: existingItem.id },

          data: {
            quantity: newQty,

            unitPrice: priceToUse,

            lineTotal: newQty * priceToUse,

            isCustomPrice: staysCustom,

            basePrice: staysCustom
              ? isOverride
                ? defaultPrice
                : existingItem.basePrice
              : null,
          },
        });
      } else {
        await tx.cartItem.create({
          data: {
            cartId: cart.id,

            productId: dto.productId,

            productName: product.name,

            sku: product.sku,

            unit: product.unit,

            quantity: dto.quantity,

            unitPrice: effectivePrice,

            lineTotal: dto.quantity * effectivePrice,

            isCustomPrice: isOverride,

            basePrice: isOverride ? defaultPrice : null,

            companyId,
          },
        });
      }

      await this.refreshCartTotals(
        tx,

        cart.id,

        cart.gstEnabled,

        cart.gstRate,

        cart.discount,
      );
    });

    return this.getCart(userId, companyId);
  }

  // UPDATE ITEM

  async updateItem(
    cartItemId: string,

    dto: UpdateCartItemDto,

    userId: string,

    companyId: string,
  ) {
    const cartItem = await this.prisma.cartItem.findFirst({
      where: { id: cartItemId, cart: { userId, companyId } },

      include: {
        cart: true,

        product: { select: { stock: true, reserved: true, basePrice: true } },
      },
    });

    if (!cartItem) throw new NotFoundException('Cart item not found');

    const newQuantity = dto.quantity ?? cartItem.quantity;

    await this.prisma.$transaction(async (tx) => {
      if (newQuantity === 0) {
        await tx.cartItem.delete({ where: { id: cartItemId } });
      } else {
        const available = Math.max(0, cartItem.product.stock - cartItem.product.reserved);
        if (newQuantity > available && newQuantity >= cartItem.quantity) {
          throw new BadRequestException(
            `Only ${available} units available in stock`,
          );
        }

        let newUnitPrice = cartItem.unitPrice;

        let isCustomPrice = cartItem.isCustomPrice;

        let basePriceSnapshot = cartItem.basePrice;

        if (dto.resetToDefaultPrice) {
          newUnitPrice = cartItem.cart.customerId
            ? await this.billingService.getCustomerPrice(
                cartItem.cart.customerId,

                cartItem.productId,

                companyId,
              )
            : cartItem.product.basePrice;

          isCustomPrice = false;

          basePriceSnapshot = null;
        } else if (dto.unitPrice !== undefined) {
          if (dto.unitPrice < 0) {
            throw new BadRequestException('Rate cannot be negative');
          }

          if (!cartItem.isCustomPrice) {
            basePriceSnapshot = cartItem.unitPrice;
          }

          newUnitPrice = dto.unitPrice;

          isCustomPrice = true;
        }

        await tx.cartItem.update({
          where: { id: cartItemId },

          data: {
            quantity: newQuantity,

            unitPrice: newUnitPrice,

            lineTotal: newQuantity * newUnitPrice,

            isCustomPrice,

            basePrice: basePriceSnapshot,
          },
        });
      }

      await this.refreshCartTotals(
        tx,

        cartItem.cartId,

        cartItem.cart.gstEnabled,

        cartItem.cart.gstRate,

        cartItem.cart.discount,
      );
    });

    return this.getCart(userId, companyId);
  }

  // REMOVE ITEM

  async removeItem(cartItemId: string, userId: string, companyId: string) {
    return this.updateItem(cartItemId, { quantity: 0 }, userId, companyId);
  }

  // UPDATE CART SETTINGS

  async updateSettings(
    dto: UpdateCartSettingsDto,

    userId: string,

    companyId: string,
  ) {
    const cart = await this.getOrCreateCart(userId, companyId);

    const customerIdProvided = dto.customerId !== undefined;

    let newCustomerId = customerIdProvided ? dto.customerId : cart.customerId;

    const newInvoiceType = dto.invoiceType ?? cart.invoiceType;

    if (newInvoiceType === InvoiceType.WALK_IN) {
      newCustomerId = null;
    }

    const repriceItems = newCustomerId !== cart.customerId;

    const gstEnabled = dto.gstEnabled ?? cart.gstEnabled;

    const gstRate = dto.gstRate === undefined
      ? cart.gstRate
      : await companyGstRate(this.prisma, companyId, dto.gstRate);

    const discount = dto.discount ?? cart.discount;

    await this.prisma.$transaction(async (tx) => {
      if (repriceItems) {
        for (const item of cart.items) {
          if (item.isCustomPrice) continue;

          const newPrice = newCustomerId
            ? await this.billingService.getCustomerPrice(
                newCustomerId,

                item.productId,

                companyId,
              )
            : item.product.basePrice;

          await tx.cartItem.update({
            where: { id: item.id },

            data: { unitPrice: newPrice, lineTotal: item.quantity * newPrice },
          });
        }
      }

      await tx.cart.update({
        where: { id: cart.id },

        data: {
          customerId: newCustomerId,

          walkInName: dto.walkInName ?? cart.walkInName,

          walkInPhone: dto.walkInPhone ?? cart.walkInPhone,

          invoiceType: newInvoiceType,

          gstEnabled,

          gstRate,

          discount,

          notes: dto.notes ?? cart.notes,
        },
      });

      await this.refreshCartTotals(tx, cart.id, gstEnabled, gstRate, discount);
    });

    return this.getCart(userId, companyId);
  }

  // CLEAR CART

  async clearCart(
    userId: string,
    companyId: string,
    externalTx?: Prisma.TransactionClient,
  ) {
    const client = externalTx ?? this.prisma;
    const cart = await this.getOrCreateCart(userId, companyId, client);

    const clear = async (tx: Prisma.TransactionClient) => {
      await tx.cartItem.deleteMany({ where: { cartId: cart.id } });

      await tx.cart.update({
        where: { id: cart.id },

        data: {
          customerId: null,

          walkInName: null,

          walkInPhone: null,

          invoiceType: InvoiceType.SALE,

          gstEnabled: false,

          gstRate: await companyGstRate(tx, companyId),

          discount: 0,

          notes: null,

          subtotal: 0,

          cgst: 0,

          sgst: 0,

          totalAmount: 0,
        },
      });
    };
    if (externalTx) await clear(externalTx);
    else await this.prisma.$transaction(clear);

    return { message: 'Cart cleared', itemCount: 0 };
  }

  // CHECKOUT

  async checkout(dto: CheckoutCartDto, userId: string, companyId: string) {
    // Reject invalid dates before creating or changing any cart/invoice records.
    resolveInvoiceDate(dto.invoiceDate);

    const cart = await this.getOrCreateCart(userId, companyId);

    if (cart.items.length === 0) {
      throw new BadRequestException(
        'Cart is empty. Add products before checkout.',
      );
    }

    const isWalkIn = cart.invoiceType === InvoiceType.WALK_IN;

    if (!isWalkIn && !cart.customerId) {
      throw new BadRequestException(
        'Please select a customer before checkout.',
      );
    }

    if (isWalkIn && !cart.walkInName) {
      throw new BadRequestException('Please enter walk-in customer name.');
    }

    // Re-verify stock

    for (const item of cart.items) {
      const product = await this.prisma.product.findUnique({
        where: { id: item.productId },

        select: { stock: true, reserved: true },
      });

      const available = product ? Math.max(0, product.stock - product.reserved) : 0;
      if (!product || available < item.quantity) {
        throw new BadRequestException(
          `Insufficient stock for "${item.productName}". Available: ${available}`,
        );
      }
    }

    // Keep the invoice, collections, ledger changes and cart clear atomic.
    const result = await this.prisma.$transaction(
      async (tx) => {
        // Old bills are locked before createInvoice locks the customer, in the
        // same order as payments, so the two never block each other.
        if (dto.extraPayment && dto.extraPayment > 0 && cart.customerId) {
          await this.billingService.lockOpenInvoices(
            tx,
            companyId,
            cart.customerId,
          );
        }

        // Build invoice DTO

        const discounts = this.shareDiscount(cart.items, cart.discount);

        const createInvoiceDto = {
          invoiceDate: dto.invoiceDate,

          invoiceType: cart.invoiceType,

          customerId: cart.customerId ?? undefined,

          walkInName: cart.walkInName ?? undefined,

          walkInPhone: cart.walkInPhone ?? undefined,

          gstEnabled: cart.gstEnabled,

          gstRate: cart.gstRate,

          notes: cart.notes ?? undefined,

          dueDate: dto.dueDate,

          items: cart.items.map((item, index) => ({
            productId: item.productId,

            quantity: item.quantity,

            unitPrice: item.unitPrice,

            discount: discounts[index],
          })),
        };

        // Create the invoice

        const invoice = await this.billingService.createInvoice(
          createInvoiceDto,

          companyId,

          userId,

          tx,
        );

        // A missed checkout records the sale and its collections on the chosen day.
        const paymentDate = invoice.invoiceDate;
        const balanceCutoff = resolveBillingDateRange({
          date: formatBillingDate(paymentDate),
        }).end;
        let previousOutstanding = 0;
        if (cart.customerId) {
          // createInvoice has already locked and debited this customer. Remove
          // this bill from the dated account balance to recover the previous due.
          const customer = await tx.customer.findUniqueOrThrow({
            where: { id: cart.customerId },
            select: { outstandingBalance: true },
          });
          const balanceWithInvoice = await getCustomerBalanceAt(
            tx,
            companyId,
            cart.customerId,
            balanceCutoff,
            customer.outstandingBalance,
          );
          previousOutstanding = Number(
            (balanceWithInvoice - invoice.totalAmount).toFixed(2),
          );
        }

        // The invoice already includes the cart discount, taken off before GST

        const finalAmount = invoice.totalAmount;

        // Build the list of real-money splits to record

        type Split = {
          mode: PaymentMode;
          amount: number;
          referenceId?: string;
        };

        let splits: Split[] = [];

        if (dto.payments && dto.payments.length > 0) {
          splits = dto.payments

            .filter((p) => p.amount > 0 && p.mode !== PaymentMode.CREDIT)

            .map((p) => ({
              mode: (p.mode as string) === 'CARD' ? PaymentMode.CASH : p.mode,

              amount: parseFloat(p.amount.toFixed(2)),

              referenceId: p.referenceId,
            }));
        } else {
          // Single-payment fast path (unchanged behavior)

          const paymentModeStr = dto.paymentMode?.toUpperCase();

          const isCreditSale = paymentModeStr === 'CREDIT' || !paymentModeStr;

          if (!isCreditSale) {
            const requestedAmount = dto.amountPaid ?? finalAmount;

            const actualPaidNow = Math.min(requestedAmount, finalAmount);

            if (actualPaidNow > 0) {
              splits = [
                {
                  mode:
                    paymentModeStr === 'CARD'
                      ? PaymentMode.CASH
                      : (paymentModeStr as PaymentMode),

                  amount: parseFloat(actualPaidNow.toFixed(2)),

                  referenceId: dto.referenceId,
                },
              ];
            }
          }
        }

        // Total being paid right now across all splits

        const paidNow = parseFloat(
          splits.reduce((s, p) => s + p.amount, 0).toFixed(2),
        );

        // Guard: cannot pay more than the invoice total

        if (paidNow > finalAmount + 0.01) {
          throw new BadRequestException(
            `Total paid (₹${paidNow}) exceeds invoice amount (₹${finalAmount}).`,
          );
        }

        const newBalance = parseFloat((finalAmount - paidNow).toFixed(2));

        const isFullyPaid = newBalance <= 0.01;

        const isPartialPayment = paidNow > 0 && !isFullyPaid;

        let finalStatus: InvoiceStatus = invoice.status;

        let finalPaidAmount = 0;

        let finalBalanceDue = finalAmount;

        if (splits.length > 0) {
          // Generate sequential payment numbers using this transaction's writes.

          const baseNumber = await this.generatePaymentNumber(
            companyId,
            paymentDate,
            tx,
          );

          // baseNumber looks like PAY-YYYYMMDD-NNN; derive sequential suffixes

          const prefix = baseNumber.slice(0, baseNumber.lastIndexOf('-') + 1);

          const startSerial = parseInt(
            baseNumber.slice(baseNumber.lastIndexOf('-') + 1),

            10,
          );

          let runningBalance: number | null = null;

          for (let i = 0; i < splits.length; i++) {
            const split = splits[i];

            const paymentNumber =
              prefix + String(startSerial + i).padStart(3, '0');

            await tx.payment.create({
              data: {
                paymentNumber,

                customerId: cart.customerId ?? null,

                walkInName: cart.walkInName ?? null,

                walkInPhone: cart.walkInPhone ?? null,

                invoiceId: invoice.id,

                companyId,

                createdById: userId,

                amount: split.amount,

                paymentMode: split.mode,

                referenceId: split.referenceId ?? null,

                paymentDate,
              },
            });

            // Ledger + outstanding only for non-walk-in (real customers)

            if (cart.customerId) {
              await tx.customer.update({
                where: { id: cart.customerId },

                data: { outstandingBalance: { decrement: split.amount } },
              });

              const updated = await tx.customer.findUnique({
                where: { id: cart.customerId },

                select: { outstandingBalance: true },
              });

              runningBalance = updated!.outstandingBalance;

              await createDatedLedgerEntry(
                tx,
                {
                  customerId: cart.customerId,

                  companyId,

                  entryType: 'PAYMENT',

                  paymentMode: split.mode,

                  referenceNo: paymentNumber,

                  description:
                    splits.length > 1
                      ? `Split payment (${split.mode}) against ${invoice.invoiceNumber}`
                      : isPartialPayment
                        ? `Partial payment against ${invoice.invoiceNumber}`
                        : `Payment against ${invoice.invoiceNumber}`,

                  debitAmount: 0,

                  creditAmount: split.amount,

                  entryDate: paymentDate,
                },
                runningBalance,
              );
            }
          }

          // Update invoice once with the summed totals

          await tx.invoice.update({
            where: { id: invoice.id },

            data: {
              paidAmount: paidNow,

              balanceDue: newBalance,

              status: isFullyPaid ? InvoiceStatus.PAID : InvoiceStatus.PARTIAL,
            },
          });

          finalStatus = isFullyPaid
            ? InvoiceStatus.PAID
            : InvoiceStatus.PARTIAL;

          finalPaidAmount = paidNow;

          finalBalanceDue = newBalance;
        }

        // Extra payment toward previous outstanding invoices.
        // Allocate the amount to unpaid invoices, oldest first, so invoice balances
        // and payment history remain consistent.
        // Extra payment toward previous outstanding.
        // 1) Allocate to unpaid old invoices, oldest first.
        // 2) Whatever is left reduces the opening balance (no invoice attached).
        if (
          dto.extraPayment !== undefined &&
          dto.extraPayment > 0 &&
          cart.customerId
        ) {
          const extraAmount = Number(dto.extraPayment.toFixed(2));
          const extraMode: PaymentMode = splits[0]?.mode ?? PaymentMode.CASH;

          const customerNow = await tx.customer.findUniqueOrThrow({
            where: { id: cart.customerId! },
            select: { outstandingBalance: true },
          });

          // Customer balance right now includes the unpaid part of the NEW bill.
          // Remove it to get what the customer owed BEFORE this bill.
          const outstandingOnBillDate = await getCustomerBalanceAt(
            tx,
            companyId,
            cart.customerId!,
            balanceCutoff,
            customerNow.outstandingBalance,
          );
          const previousOutstanding = Number(
            (outstandingOnBillDate - finalBalanceDue).toFixed(2),
          );

          if (extraAmount > previousOutstanding + 0.01) {
            throw new BadRequestException(
              `Extra payment ₹${extraAmount} exceeds previous outstanding ₹${Math.max(0, previousOutstanding)}.`,
            );
          }

          const unpaidInvoices = await tx.invoice.findMany({
            where: {
              companyId,
              customerId: cart.customerId!,
              status: { in: [InvoiceStatus.CONFIRMED, InvoiceStatus.PARTIAL] },
              balanceDue: { gt: 0 },
              invoiceDate: { lte: balanceCutoff },
              id: { not: invoice.id },
            },
            orderBy: [{ invoiceDate: 'asc' }, { createdAt: 'asc' }],
          });

          const firstPaymentNumber = await this.generatePaymentNumber(
            companyId,
            paymentDate,
            tx,
          );
          const lastDash = firstPaymentNumber.lastIndexOf('-');
          const paymentPrefix = firstPaymentNumber.slice(0, lastDash + 1);
          let nextSerial =
            Number.parseInt(firstPaymentNumber.slice(lastDash + 1), 10) || 1;
          let remaining = extraAmount;
          // One ledger row per receipt, so deleting or editing one bill later
          // moves only that bill's share.
          const receipts: Array<{
            paymentNumber: string;
            amount: number;
            description: string;
          }> = [];

          // Step 1: old invoices, oldest first
          for (const oldInvoice of unpaidInvoices) {
            if (remaining <= 0.001) break;

            const oldBalance = Number(oldInvoice.balanceDue);
            const allocatedAmount = Number(
              Math.min(remaining, oldBalance).toFixed(2),
            );
            if (allocatedAmount <= 0) continue;

            const newPaidAmount = Number(
              (Number(oldInvoice.paidAmount) + allocatedAmount).toFixed(2),
            );
            const newBalanceDue = Number(
              Math.max(0, oldBalance - allocatedAmount).toFixed(2),
            );

            const paymentNumber =
              paymentPrefix + String(nextSerial++).padStart(3, '0');
            const payment = await tx.payment.create({
              data: {
                paymentNumber,
                customerId: cart.customerId!,
                invoiceId: oldInvoice.id,
                companyId,
                createdById: userId,
                amount: allocatedAmount,
                paymentMode: extraMode,
                referenceId: dto.referenceId ?? null,
                notes: `Extra payment allocated to ${oldInvoice.invoiceNumber}`,
                paymentDate,
              },
            });

            await tx.invoice.update({
              where: { id: oldInvoice.id },
              data: {
                paidAmount: newPaidAmount,
                balanceDue: newBalanceDue,
                status:
                  newBalanceDue <= 0.01
                    ? InvoiceStatus.PAID
                    : InvoiceStatus.PARTIAL,
              },
            });

            if (oldInvoice.eventOrderId) {
              await this.billingService.recordEventReceipt(
                tx,
                oldInvoice.eventOrderId,
                payment,
                newPaidAmount,
              );
            }

            receipts.push({
              paymentNumber,
              amount: allocatedAmount,
              description: extraPaymentDescription(oldInvoice.invoiceNumber),
            });
            remaining = Number((remaining - allocatedAmount).toFixed(2));
          }

          // Step 2: leftover goes against the opening balance (no invoice)
          if (remaining > 0.001) {
            const paymentNumber =
              paymentPrefix + String(nextSerial++).padStart(3, '0');
            receipts.push({
              paymentNumber,
              amount: remaining,
              description: extraPaymentDescription(),
            });
            await tx.payment.create({
              data: {
                paymentNumber,
                customerId: cart.customerId!,
                invoiceId: null,
                companyId,
                createdById: userId,
                amount: remaining,
                paymentMode: extraMode,
                referenceId: dto.referenceId ?? null,
                notes: 'Extra payment against opening balance',
                paymentDate,
              },
            });
          }

          await tx.customer.update({
            where: { id: cart.customerId! },
            data: { outstandingBalance: { decrement: extraAmount } },
          });

          const updatedCustomer = await tx.customer.findUniqueOrThrow({
            where: { id: cart.customerId! },
            select: { outstandingBalance: true },
          });

          let balance = updatedCustomer.outstandingBalance + extraAmount;
          for (const receipt of receipts) {
            balance = Number((balance - receipt.amount).toFixed(2));
            await createDatedLedgerEntry(
              tx,
              {
                customerId: cart.customerId!,
                companyId,
                entryType: 'PAYMENT',
                paymentMode: extraMode,
                referenceNo: receipt.paymentNumber,
                description: receipt.description,
                debitAmount: 0,
                creditAmount: receipt.amount,
                entryDate: paymentDate,
              },
              balance,
            );
          }
        }

        // Clear the cart only after extra-payment processing succeeds.
        await this.clearCart(userId, companyId, tx);

        return {
          message: isPartialPayment
            ? 'Checkout successful (partial payment recorded)'
            : 'Checkout successful',

          invoice: {
            id: invoice.id,
            customer: invoice.customer,

            invoiceNumber: invoice.invoiceNumber,

            invoiceDate: invoice.invoiceDate,

            createdAt: invoice.createdAt,

            totalAmount: finalAmount,

            paidAmount: finalPaidAmount,

            balanceDue: finalBalanceDue,

            status: finalStatus,
          },

          extraPaymentCollected: dto.extraPayment ?? 0,

          // Receipt account balances must include previous dues, even when the
          // newly created invoice itself is fully paid and has balanceDue = 0.
          customerBalance: cart.customerId
            ? {
                previousOutstanding,
                currentInvoiceAmount: finalAmount,
                paidForCurrentInvoice: paidNow,
                paidTowardPrevious: dto.extraPayment ?? 0,
                totalReceived: Number(
                  (paidNow + (dto.extraPayment ?? 0)).toFixed(2),
                ),
                remainingOutstanding: Number(
                  (
                    previousOutstanding +
                    finalBalanceDue -
                    (dto.extraPayment ?? 0)
                  ).toFixed(2),
                ),
                effectiveDate: paymentDate,
              }
            : null,
        };
      },
      { timeout: 30000 },
    );

    // Read final stock only after the checkout transaction has committed.
    this.billingService.notifyInvoiceStock(
      cart.items.map((item) => item.productId),
      companyId,
    );
    return result;
  }

  // PRIVATE HELPER: Refresh Cart Totals

  private async refreshCartTotals(
    tx: any,

    cartId: string,

    gstEnabled: boolean,

    gstRate: number,

    discount: number,
  ) {
    const freshItems = await tx.cartItem.findMany({ where: { cartId } });

    const totals = this.calculateCartTotals(
      freshItems,

      gstEnabled,

      gstRate,

      discount,
    );

    await tx.cart.update({ where: { id: cartId }, data: totals });
  }
}
