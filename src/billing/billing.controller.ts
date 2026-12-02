import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  Delete,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiResponse,
  ApiQuery,
  ApiSecurity,
  ApiParam,
} from '@nestjs/swagger';
import { BillingService } from './billing.service';
import {
  CreateInvoiceDto,
  CreatePaymentDto,
  InvoiceFilterDto,
  PaymentFilterDto,
  OutstandingFilterDto,
  UpdateInvoiceDto,
  DailySummaryFilterDto,
} from './dto/billing.dto';

import { Role } from '@prisma/client';
import { JwtAuthGuard } from 'src/common/guards/jwt-auth.guard';
import { RolesGuard } from 'src/common/guards/roles.guard';
import { Roles } from 'src/common/decorators/roles.decorator';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { CompanyScopeGuard } from 'src/common/guards/company-scope.guard';
import { CurrentCompany } from 'src/common/guards/current-company.decorator';
import { CorrectInvoiceDto } from './dto/update-invoice.dto';
import { UpdatePaymentDto } from './dto/update-payment.dto';

interface JwtUser {
  sub: string;
  role: Role;
}

@ApiTags('Billing & POS')
@ApiBearerAuth()
@ApiSecurity('X-Company-Id')
@UseGuards(JwtAuthGuard, CompanyScopeGuard, RolesGuard)
@Controller('billing')
export class BillingController {
  constructor(private readonly billingService: BillingService) {}

  // ──────────────────────────────────────────────────────────────────────
  // POS ENDPOINTS
  // ──────────────────────────────────────────────────────────────────────

  @Get('pos/products')
  @Roles(Role.ADMIN, Role.STAFF)
  @ApiOperation({
    summary: 'Get products for POS grid',
    description:
      'Returns active, in-stock products for the Quick Billing product grid. Supports search by name or SKU.',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    description: 'Search by name or SKU',
  })
  async getPOSProducts(
    @CurrentCompany() companyId: string,
    @Query('search') search?: string,
  ) {
    return this.billingService.getPOSProducts(companyId, search);
  }

  @Get('pos/customer-price/:customerId/:productId')
  @Roles(Role.ADMIN, Role.STAFF)
  @ApiOperation({
    summary: 'Get effective price for customer + product',
    description: 'Returns custom price if set, otherwise base product price.',
  })
  async getCustomerPrice(
    @Param('customerId') customerId: string,
    @Param('productId') productId: string,
    @CurrentCompany() companyId: string,
  ) {
    const price = await this.billingService.getCustomerPrice(
      customerId,
      productId,
      companyId,
    );
    return { price };
  }

  // ──────────────────────────────────────────────────────────────────────
  // INVOICE ENDPOINTS
  // ──────────────────────────────────────────────────────────────────────

  @Post('invoices')
  @Roles(Role.ADMIN, Role.STAFF)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Create a new invoice',
    description:
      'Creates invoice with line items. Automatically reduces stock and updates customer outstanding balance. ' +
      'Optionally send invoiceDate (YYYY-MM-DD) for a missed bill; defaults to now and rejects future dates.',
  })
  @ApiResponse({ status: 201, description: 'Invoice created successfully' })
  @ApiResponse({
    status: 400,
    description: 'Validation error (missing customer, invalid products, etc.)',
  })
  async createInvoice(
    @Body() dto: CreateInvoiceDto,
    @CurrentUser() user: JwtUser,
    @CurrentCompany() companyId: string,
  ) {
    return this.billingService.createInvoice(dto, companyId, user.sub);
  }

  @Get('invoices')
  @Roles(Role.ADMIN, Role.STAFF)
  @ApiOperation({
    summary: 'List invoices with filters',
    description:
      'Paginated invoice list. Filter by status, customer, date range, or search by invoice number.',
  })
  async findAllInvoices(
    @Query() filters: InvoiceFilterDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.billingService.findAllInvoices(filters, companyId);
  }

  @Get('invoices/:id')
  @Roles(Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'Get invoice by ID with full details' })
  async findInvoice(
    @Param('id') id: string,
    @CurrentCompany() companyId: string,
  ) {
    return this.billingService.findInvoiceById(id, companyId);
  }

  @Patch('invoices/:id')
  @Roles(Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'Update invoice notes or due date' })
  async updateInvoice(
    @Param('id') id: string,
    @Body() dto: UpdateInvoiceDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.billingService.updateInvoice(id, dto, companyId);
  }

  @Patch('invoices/:id/correct')
  @Roles(Role.SUPER_ADMIN)
  @ApiOperation({
    summary: 'Correct invoice metadata (SUPER_ADMIN only)',
    description:
      'Fix wrong payment mode or reference. Updates the invoice AND all linked payment records atomically.',
  })
  @ApiParam({ name: 'id', description: 'Invoice ID' })
  correctInvoice(
    @Param('id') id: string,
    @Body() dto: CorrectInvoiceDto,
    @CurrentUser() user: JwtUser,
    @CurrentCompany() companyId: string,
  ) {
    return this.billingService.correctInvoice(companyId, id, dto, user.sub);
  }

  @Patch('invoices/:id/cancel')
  @Roles(Role.ADMIN)
  @ApiOperation({
    summary: 'Cancel an invoice',
    description:
      'Cancels a confirmed/partial invoice. Restores stock (including raw materials) and reverses customer outstanding. Cannot cancel PAID invoices.',
  })
  async cancelInvoice(
    @Param('id') id: string,
    @CurrentUser() user: JwtUser,
    @CurrentCompany() companyId: string,
  ) {
    return this.billingService.cancelInvoice(id, companyId, user.sub);
  }

  @Delete('invoices/:id')
  @Roles(Role.SUPER_ADMIN)
  @ApiOperation({
    summary: 'Hard delete an invoice (SUPER_ADMIN only)',
    description:
      'Permanently removes the invoice, refunds payments, restores stock, and rolls back customer outstanding balance. Use for wrongly-generated invoices only.',
  })
  @ApiResponse({ status: 200, description: 'Invoice deleted successfully' })
  @ApiResponse({
    status: 403,
    description: 'Only SUPER_ADMIN can delete invoices',
  })
  @ApiResponse({ status: 404, description: 'Invoice not found' })
  deleteInvoice(
    @Param('id') id: string,
    @CurrentUser() user: JwtUser,
    @CurrentCompany() companyId: string,
  ) {
    return this.billingService.deleteInvoice(id, companyId, user.sub);
  }

  // ──────────────────────────────────────────────────────────────────────
  // PAYMENT ENDPOINTS
  // ──────────────────────────────────────────────────────────────────────

  @Post('payments')
  @Roles(Role.ADMIN, Role.STAFF)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Record a payment',
    description:
      'Records payment against a specific invoice or overall outstanding. Updates customer ledger.',
  })
  @ApiResponse({ status: 201, description: 'Payment recorded successfully' })
  @ApiResponse({
    status: 400,
    description: 'Payment exceeds balance due / invalid invoice',
  })
  async createPayment(
    @Body() dto: CreatePaymentDto,
    @CurrentUser() user: JwtUser,
    @CurrentCompany() companyId: string,
  ) {
    return this.billingService.createPayment(dto, companyId, user.sub);
  }

  @Patch('payments/:id')
  @Roles(Role.SUPER_ADMIN)
  @ApiOperation({
    summary: 'Edit a payment (SUPER_ADMIN only)',
    description:
      'Send adjustInvoiceTotal: true to correct a single-receipt sale price together with its payment. Updates invoice lines, GST, paid status, customer dues and ledger atomically. Without this flag only the receipt is corrected.',
  })
  @ApiResponse({
    status: 403,
    description: 'Only SUPER_ADMIN can edit payments',
  })
  updatePayment(
    @Param('id') id: string,
    @Body() dto: UpdatePaymentDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.billingService.updatePayment(id, dto, companyId);
  }

  @Delete('payments/:id')
  @Roles(Role.SUPER_ADMIN)
  @ApiOperation({
    summary: 'Delete a payment (SUPER_ADMIN only)',
    description:
      'For invoice-linked receipts, deletes the entire sale and all its receipts, restores stock and corrects customer ledger and dues. On-account receipts without an invoice are reversed individually. Event invoices must be deleted from Event Orders.',
  })
  @ApiResponse({
    status: 403,
    description: 'Only SUPER_ADMIN can delete payments',
  })
  deletePayment(
    @Param('id') id: string,
    @CurrentCompany() companyId: string,
    @CurrentUser() user: JwtUser,
  ) {
    return this.billingService.deletePayment(id, companyId, user.sub);
  }

  @Get('payments')
  @Roles(Role.ADMIN, Role.STAFF)
  @ApiOperation({
    summary: "List payments with today's summary",
    description:
      "Returns payments newest recorded first (createdAt descending), with a stable ID tie-breaker, plus today's Cash/UPI/Bank breakdown. Date filters and summaries use paymentDate, including backdated bills. Supports paymentMode, customerId, dateFrom and dateTo filters.",
  })
  async findAllPayments(
    @Query() filters: PaymentFilterDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.billingService.findAllPayments(filters, companyId);
  }

  // ──────────────────────────────────────────────────────────────────────
  // OUTSTANDING
  // ──────────────────────────────────────────────────────────────────────

  @Get('outstanding')
  @Roles(Role.ADMIN, Role.STAFF)
  @ApiOperation({
    summary: 'Get outstanding dues',
    description:
      'Returns customers with pending payments. Includes risk classification (HIGH >15d, MEDIUM 7-15d, RECENT <7d). Supports search (name/code/phone) and sortBy (risk/amount/days/lastPaid).',
  })
  @ApiQuery({
    name: 'risk',
    required: false,
    enum: ['HIGH', 'MEDIUM', 'RECENT'],
    description: 'Filter by risk level',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    description: 'Search by name, customerCode, or phone',
  })
  @ApiQuery({
    name: 'sortBy',
    required: false,
    enum: ['risk', 'amount', 'days', 'lastPaid'],
    description: 'Sort order (default: risk)',
  })
  async getOutstanding(
    @Query() filters: OutstandingFilterDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.billingService.getOutstanding(filters, companyId);
  }

  @Get('day-closing')
  @Roles(Role.ADMIN, Role.STAFF)
  @ApiOperation({
    summary: 'Get day-closing report with customer opening and closing dues',
    description:
      'Returns the billing summary plus customerWiseSales and customerTotals. ' +
      'oldBalance is the account balance before the selected period; newBalance is the balance at period end. ' +
      'Includes payment-only customers, previous dues, historical payments and carry-forward balances. ' +
      'Defaults to today in Asia/Kolkata. Supports date or dateFrom/dateTo.',
  })
  getDayClosingReport(
    @Query() filters: DailySummaryFilterDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.billingService.getDayClosingReport(companyId, filters);
  }

  @Get('daily-summary')
  @Roles(Role.ADMIN, Role.STAFF)
  @ApiOperation({
    summary: 'Get daily / range billing summary',
    description:
      'Returns aggregated stats for a single day (via `date`) or a date range (via `dateFrom` + `dateTo`). Defaults to today if nothing is provided.',
  })
  @ApiQuery({
    name: 'date',
    required: false,
    description:
      'Single date (YYYY-MM-DD). Ignored if dateFrom/dateTo are provided.',
  })
  @ApiQuery({
    name: 'dateFrom',
    required: false,
    description: 'Range start (YYYY-MM-DD). Use with dateTo.',
  })
  @ApiQuery({
    name: 'dateTo',
    required: false,
    description: 'Range end (YYYY-MM-DD). Use with dateFrom.',
  })
  async getDailySummary(
    @Query() filters: DailySummaryFilterDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.billingService.getDailySummary(companyId, filters);
  }
}
