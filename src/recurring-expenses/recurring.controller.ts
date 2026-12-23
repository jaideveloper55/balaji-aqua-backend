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
import { RecurringService } from './recurring.service';
import { CreateRecurringDto } from './dto/create-recurring.dto';
import { UpdateRecurringDto } from './dto/update-recurring.dto';
import { QueryRecurringDto } from './dto/query-recurring.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentCompany } from '../common/guards/current-company.decorator';
import { Roles } from '../common/decorators/roles.decorator';

@ApiTags('Recurring Expenses')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('recurring-expenses')
export class RecurringController {
  constructor(private readonly recurringService: RecurringService) {}

  @Post()
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'Create a recurring schedule' })
  @ApiResponse({ status: 201, description: 'Schedule created' })
  create(@CurrentCompany() companyId: string, @Body() dto: CreateRecurringDto) {
    return this.recurringService.create(companyId, dto);
  }

  @Get()
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'List recurring schedules' })
  findAll(
    @CurrentCompany() companyId: string,
    @Query() query: QueryRecurringDto,
  ) {
    return this.recurringService.findAll(companyId, query);
  }

  @Get('stats')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'Recurring summary stats' })
  getStats(@CurrentCompany() companyId: string) {
    return this.recurringService.getStats(companyId);
  }

  @Get('reminders')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({
    summary: 'Active due-date reminders (tiered by urgency, unacknowledged)',
  })
  getReminders(@CurrentCompany() companyId: string) {
    return this.recurringService.getReminders(companyId);
  }

  @Patch(':id/acknowledge')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'Acknowledge a reminder (stops it for this cycle)' })
  acknowledge(@CurrentCompany() companyId: string, @Param('id') id: string) {
    return this.recurringService.acknowledge(companyId, id);
  }

  @Get(':id')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'Get one schedule' })
  findOne(@CurrentCompany() companyId: string, @Param('id') id: string) {
    return this.recurringService.findOne(companyId, id);
  }

  @Patch(':id')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'Update a schedule' })
  update(
    @CurrentCompany() companyId: string,
    @Param('id') id: string,
    @Body() dto: UpdateRecurringDto,
  ) {
    return this.recurringService.update(companyId, id, dto);
  }

  @Patch(':id/toggle-pause')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'Pause / resume a schedule' })
  togglePause(@CurrentCompany() companyId: string, @Param('id') id: string) {
    return this.recurringService.togglePause(companyId, id);
  }

  @Delete(':id')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete a schedule' })
  remove(@CurrentCompany() companyId: string, @Param('id') id: string) {
    return this.recurringService.remove(companyId, id);
  }
}
