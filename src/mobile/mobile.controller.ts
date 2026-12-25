import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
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
import { CurrentCompany } from 'src/common/guards/current-company.decorator';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import type { JwtPayload } from 'src/common/decorators/current-user.decorator';
import { CreateMobileBillDto } from './dto/create-mobile-bill.dto';
import { MobileBillsService } from './mobile-bills.service';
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
}
