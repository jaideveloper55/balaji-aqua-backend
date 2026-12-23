import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentCompany } from '../common/guards/current-company.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { VendorsService } from './Vendors.service';
import { CreateVendorDto } from './dto/Create vendor.dto';
import { QueryVendorDto } from './dto/Query vendor.dto';
import { UpdateVendorDto } from './dto/Update vendor.dto';

@ApiTags('Vendors')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('vendors')
export class VendorsController {
  constructor(private readonly vendorsService: VendorsService) {}

  @Post()
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'Create a vendor' })
  @ApiResponse({ status: 201, description: 'Vendor created' })
  create(@CurrentCompany() companyId: string, @Body() dto: CreateVendorDto) {
    return this.vendorsService.create(companyId, dto);
  }

  @Get()
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'List vendors with paid YTD & outstanding' })
  findAll(@CurrentCompany() companyId: string, @Query() query: QueryVendorDto) {
    return this.vendorsService.findAll(companyId, query);
  }

  @Get('stats')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'Vendor summary stats' })
  getStats(@CurrentCompany() companyId: string) {
    return this.vendorsService.getStats(companyId);
  }

  @Get('simple')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'Simple list for dropdowns' })
  listSimple(@CurrentCompany() companyId: string) {
    return this.vendorsService.listSimple(companyId);
  }

  @Get(':id')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'Get one vendor' })
  findOne(@CurrentCompany() companyId: string, @Param('id') id: string) {
    return this.vendorsService.findOne(companyId, id);
  }

  @Patch(':id')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'Update a vendor' })
  update(
    @CurrentCompany() companyId: string,
    @Param('id') id: string,
    @Body() dto: UpdateVendorDto,
  ) {
    return this.vendorsService.update(companyId, id, dto);
  }

  @Delete(':id')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete a vendor' })
  remove(@CurrentCompany() companyId: string, @Param('id') id: string) {
    return this.vendorsService.remove(companyId, id);
  }
}
