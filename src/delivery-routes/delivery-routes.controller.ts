import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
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
import { Roles } from 'src/common/decorators/roles.decorator';
import { CompanyScopeGuard } from 'src/common/guards/company-scope.guard';
import { CurrentCompany } from 'src/common/guards/current-company.decorator';
import { JwtAuthGuard } from 'src/common/guards/jwt-auth.guard';
import { RolesGuard } from 'src/common/guards/roles.guard';
import { DeliveryRoutesService } from './delivery-routes.service';
import {
  CreateDeliveryRouteDto,
  UpdateDeliveryRouteDto,
} from './dto/delivery-route.dto';

@ApiTags('Delivery Routes')
@ApiBearerAuth('JWT-auth')
@ApiHeader({
  name: 'X-Company-Id',
  description: 'Active company UUID',
  required: true,
})
@UseGuards(JwtAuthGuard, RolesGuard, CompanyScopeGuard)
@Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
@Controller('delivery-routes')
export class DeliveryRoutesController {
  constructor(private readonly service: DeliveryRoutesService) {}

  @Get()
  @ApiOperation({ summary: 'All routes with their stops in delivery order' })
  findAll(@CurrentCompany() companyId: string) {
    return this.service.findAll(companyId);
  }

  @Get('customers')
  @ApiOperation({ summary: 'Active customers with their area, for the form' })
  customers(@CurrentCompany() companyId: string) {
    return this.service.customers(companyId);
  }

  @Post()
  @ApiOperation({ summary: 'Add a route; its delivery boy gets its orders' })
  @ApiResponse({ status: 409, description: 'Name already used' })
  create(
    @Body() dto: CreateDeliveryRouteDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.service.create(dto, companyId);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Change the name, stops or delivery boy' })
  @ApiResponse({ status: 409, description: 'Name already used' })
  update(
    @Param('id') id: string,
    @Body() dto: UpdateDeliveryRouteDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.service.update(id, dto, companyId);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a route; customers and orders stay' })
  remove(@Param('id') id: string, @CurrentCompany() companyId: string) {
    return this.service.remove(id, companyId);
  }
}
