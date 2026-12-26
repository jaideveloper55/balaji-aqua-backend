import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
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
import { CurrentCompany } from 'src/common/guards/current-company.decorator';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import type { JwtPayload } from 'src/common/decorators/current-user.decorator';
import { CreateMobileBillDto } from './dto/create-mobile-bill.dto';
import { CreateMobileCollectionDto } from './dto/create-mobile-collection.dto';
import { MobileDeviceDto } from './dto/mobile-device.dto';
import { MobileBillsService } from './mobile-bills.service';
import { MobileCollectionsService } from './mobile-collections.service';
import { MobileDevicesService } from './mobile-devices.service';
import { MobileService } from './mobile.service';
import { QueryMobileCustomersDto } from './dto/query-mobile-customers.dto';

// The delivery app. A delivery boy may bill any customer of the company, but these routes send
// only what the app shows: no GST number, email, notes or cost prices.
@ApiTags('Mobile')
@ApiBearerAuth('JWT-auth')
@ApiHeader({
  name: 'X-Company-Id',
  description: 'Active company UUID',
  required: true,
})
@UseGuards(JwtAuthGuard, RolesGuard, CompanyScopeGuard)
@Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF, Role.DELIVERY_BOY)
@Controller('mobile')
export class MobileController {
  constructor(
    private readonly service: MobileService,
    private readonly bills: MobileBillsService,
    private readonly collections: MobileCollectionsService,
    private readonly devices: MobileDevicesService,
  ) {}

  @Get('customers')
  @ApiOperation({ summary: 'Customers with dues and jars, paged' })
  customers(
    @Query() q: QueryMobileCustomersDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.service.findCustomers(q, companyId);
  }

  @Get('customers/:id/products')
  @ApiOperation({
    summary: "One customer and the products at that customer's prices",
  })
  products(@Param('id') id: string, @CurrentCompany() companyId: string) {
    return this.service.getCustomerProducts(id, companyId);
  }

  @Get('products')
  @ApiOperation({ summary: 'Products at the usual prices, for walk-in bills' })
  walkInProducts(@CurrentCompany() companyId: string) {
    return this.service.getProducts(companyId);
  }

  @Get('today')
  @ApiOperation({
    summary:
      "Today's bills and collections: a delivery boy's own, or everyone's for the office",
  })
  async today(
    @CurrentCompany() companyId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    const [bills, collections] = await Promise.all([
      this.bills.findToday(companyId, user),
      this.collections.findToday(companyId, user),
    ]);
    return { bills, collections };
  }

  @Get('bills/:id')
  @ApiOperation({ summary: 'One bill, by its invoice id' })
  bill(
    @Param('id') id: string,
    @CurrentCompany() companyId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.bills.findOne(id, companyId, user);
  }

  @Post('bills')
  @HttpCode(HttpStatus.OK) // a repeat returns the bill that already exists
  @ApiOperation({
    summary:
      'Save a bill: invoice, stock, payment, jars and the delivery order together',
  })
  @ApiResponse({
    status: 409,
    description: 'Prices changed, or the order is no longer pending',
  })
  createBill(
    @Body() dto: CreateMobileBillDto,
    @CurrentCompany() companyId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.bills.create(dto, companyId, user);
  }

  @Get('collections/:id')
  @ApiOperation({ summary: 'One collection of dues and/or jars' })
  collection(
    @Param('id') id: string,
    @CurrentCompany() companyId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.collections.findOne(id, companyId, user);
  }

  @Post('collections')
  @HttpCode(HttpStatus.OK) // a repeat returns the one that already exists
  @ApiOperation({
    summary: 'Collect old dues and/or empty jars, without a sale',
  })
  createCollection(
    @Body() dto: CreateMobileCollectionDto,
    @CurrentCompany() companyId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.collections.create(dto, companyId, user);
  }

  @Put('device')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: "Send this user's alerts to this phone" })
  registerDevice(
    @Body() dto: MobileDeviceDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.devices.register(dto.token, user.sub);
  }

  @Delete('device')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Stop alerts on this phone (signing out)' })
  removeDevice(@Body() dto: MobileDeviceDto, @CurrentUser() user: JwtPayload) {
    return this.devices.remove(dto.token, user.sub);
  }
}
