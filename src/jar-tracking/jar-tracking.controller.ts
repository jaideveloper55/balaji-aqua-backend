import {
  Body,
  Controller,
  Delete,
  Get,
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
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { Roles } from 'src/common/decorators/roles.decorator';
import { CompanyScopeGuard } from 'src/common/guards/company-scope.guard';
import { CurrentCompany } from 'src/common/guards/current-company.decorator';
import { JwtAuthGuard } from 'src/common/guards/jwt-auth.guard';
import { RolesGuard } from 'src/common/guards/roles.guard';
import { CreateJarEntriesDto } from './dto/create-jar-entries.dto';
import { QueryJarEntriesDto } from './dto/query-jar-entries.dto';
import { UpdateJarLimitDto } from './dto/update-jar-limit.dto';
import { JarEntriesService } from './jar-entries.service';
import { JarOverviewService } from './jar-overview.service';

@ApiTags('Jar tracking')
@ApiBearerAuth('JWT-auth')
@ApiHeader({
  name: 'X-Company-Id',
  description: 'Active company UUID',
  required: true,
})
@UseGuards(JwtAuthGuard, RolesGuard, CompanyScopeGuard)
@Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
@Controller('jar-tracking')
export class JarTrackingController {
  constructor(
    private readonly entries: JarEntriesService,
    private readonly overview: JarOverviewService,
  ) {}

  @Get('overview')
  @ApiOperation({ summary: 'Totals, 14-day chart and drivers' })
  getOverview(@CurrentCompany() companyId: string) {
    return this.overview.getOverview(companyId);
  }

  @Get('customers')
  @ApiOperation({ summary: 'Jars held, last visit and status per customer' })
  getCustomers(@CurrentCompany() companyId: string) {
    return this.overview.getCustomers(companyId);
  }

  @Get('customers/:id/entries')
  @ApiOperation({ summary: "A customer's last 100 moves, with the balance" })
  getCustomerEntries(
    @Param('id') id: string,
    @CurrentCompany() companyId: string,
  ) {
    return this.entries.findForCustomer(id, companyId);
  }

  @Patch('customers/:id/limit')
  @ApiOperation({ summary: 'Set the most jars a customer should hold' })
  setLimit(
    @Param('id') id: string,
    @Body() dto: UpdateJarLimitDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.overview.setLimit(id, dto.jarLimit, companyId);
  }

  @Get('entries')
  @ApiOperation({ summary: 'Jar history, newest first' })
  findAll(
    @Query() query: QueryJarEntriesDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.entries.findAll(query, companyId);
  }

  @Post('entries')
  @ApiOperation({ summary: 'Record jar moves; saves all of them or none' })
  @ApiResponse({ status: 409, description: 'Not enough jars' })
  create(
    @Body() dto: CreateJarEntriesDto,
    @CurrentCompany() companyId: string,
    @CurrentUser('sub') userId: string,
  ) {
    return this.entries.create(dto.entries, companyId, userId);
  }

  @Delete('entries/:id')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiOperation({ summary: 'Delete an entry and undo its jars' })
  @ApiResponse({ status: 409, description: 'Made by a bill, or in use' })
  remove(@Param('id') id: string, @CurrentCompany() companyId: string) {
    return this.entries.remove(id, companyId);
  }
}
