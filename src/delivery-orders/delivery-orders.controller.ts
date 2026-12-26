import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from 'src/common/guards/jwt-auth.guard';
import { RolesGuard } from 'src/common/guards/roles.guard';
import { CompanyScopeGuard } from 'src/common/guards/company-scope.guard';
import { Roles } from 'src/common/decorators/roles.decorator';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { CurrentCompany } from 'src/common/guards/current-company.decorator';
import type { JwtPayload } from 'src/common/decorators/current-user.decorator';
import { DeliveryOrdersService } from './delivery-orders.service';
import { CreateDeliveryOrderDto } from './dto/create-delivery-order.dto';
import {
  AssignDeliveryOrderDto,
  UpdateDeliveryOrderDto,
} from './dto/update-delivery-order.dto';
import {
  CancelDeliveryOrderDto,
  DeliverOrderDto,
  FailedDeliveryDto,
} from './dto/deliver-order.dto';
import {
  DeliveryOptionsQueryDto,
  QueryDeliveryOrdersDto,
} from './dto/query-delivery-orders.dto';

// Office roles plan the work; the delivery boy only sees and completes his own orders.
const OFFICE = [Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF];
const EVERYONE = [...OFFICE, Role.DELIVERY_BOY];

@ApiTags('Delivery Orders')
@ApiBearerAuth('JWT-auth')
@ApiHeader({
  name: 'X-Company-Id',
  description: 'Active company UUID',
  required: true,
})
@UseGuards(JwtAuthGuard, RolesGuard, CompanyScopeGuard)
@Controller('delivery-orders')
export class DeliveryOrdersController {
  constructor(private readonly service: DeliveryOrdersService) {}

  // NOTE: fixed paths (stats, options) must stay above ':id'

  @Get('stats')
  @Roles(...EVERYONE)
  @ApiOperation({ summary: "Today's numbers for the four cards (India day)" })
  stats(@CurrentCompany() companyId: string, @CurrentUser() user: JwtPayload) {
    return this.service.getStats(companyId, user);
  }

  @Get('options')
  @Roles(...OFFICE)
  @ApiOperation({
    summary: "Delivery boys + products (priced at the customer's rates)",
  })
  options(
    @Query() q: DeliveryOptionsQueryDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.service.getOptions(companyId, q.customerId);
  }

  @Get()
  @Roles(...EVERYONE)
  @ApiOperation({ summary: 'List orders with filters, paging and tab counts' })
  findAll(
    @Query() q: QueryDeliveryOrdersDto,
    @CurrentCompany() companyId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.service.findAll(q, companyId, user);
  }

  @Get(':id')
  @Roles(...EVERYONE)
  @ApiOperation({ summary: 'Get one order' })
  @ApiResponse({
    status: 404,
    description: 'Not found (or not yours, for a delivery boy)',
  })
  findOne(
    @Param('id') id: string,
    @CurrentCompany() companyId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.service.findOne(id, companyId, user);
  }

  @Post()
  @Roles(...OFFICE)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Book a delivery order (no stock or balance change yet)',
  })
  create(
    @Body() dto: CreateDeliveryOrderDto,
    @CurrentCompany() companyId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.service.create(dto, companyId, user.sub);
  }

  @Patch(':id')
  @Roles(...OFFICE)
  @ApiOperation({
    summary: 'Edit a pending order (date, slot, items, note, delivery boy)',
  })
  @ApiResponse({ status: 409, description: 'Order is no longer pending' })
  update(
    @Param('id') id: string,
    @Body() dto: UpdateDeliveryOrderDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.service.update(id, dto, companyId);
  }

  @Patch(':id/assign')
  @Roles(...OFFICE)
  @ApiOperation({ summary: 'Assign or un-assign the delivery boy' })
  assign(
    @Param('id') id: string,
    @Body() dto: AssignDeliveryOrderDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.service.assign(id, dto.assignedToId ?? null, companyId);
  }

  @Post(':id/deliver')
  @Roles(...EVERYONE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Mark delivered: creates the bill, reduces stock, adds to customer balance',
  })
  @ApiResponse({
    status: 400,
    description: 'Not enough stock / nothing delivered',
  })
  @ApiResponse({ status: 409, description: 'Already delivered or cancelled' })
  deliver(
    @Param('id') id: string,
    @Body() dto: DeliverOrderDto,
    @CurrentCompany() companyId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.service.deliver(id, dto, companyId, user);
  }

  @Post(':id/failed')
  @Roles(...EVERYONE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Could not deliver: saves the reason, the order stays pending',
  })
  @ApiResponse({ status: 409, description: 'Already delivered or cancelled' })
  markFailed(
    @Param('id') id: string,
    @Body() dto: FailedDeliveryDto,
    @CurrentCompany() companyId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.service.markFailed(id, dto, companyId, user);
  }

  @Post(':id/cancel')
  @Roles(...OFFICE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Cancel a pending order (nothing to undo: no stock moved yet)',
  })
  cancel(
    @Param('id') id: string,
    @Body() dto: CancelDeliveryOrderDto,
    @CurrentCompany() companyId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.service.cancel(id, dto, companyId, user.sub);
  }

  @Delete(':id')
  @Roles(Role.SUPER_ADMIN)
  @ApiOperation({
    summary: 'Permanently delete an order that has no bill (Super Admin)',
  })
  @ApiResponse({ status: 409, description: 'The order still has a bill' })
  remove(@Param('id') id: string, @CurrentCompany() companyId: string) {
    return this.service.remove(id, companyId);
  }
}
