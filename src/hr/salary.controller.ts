import { Body, Delete, Get, Param, Post, Put, Query } from '@nestjs/common';
import { ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { CurrentCompany } from 'src/common/guards/current-company.decorator';
import { AdvancesService } from './advances.service';
import { MonthQueryDto } from './dto/attendance.dto';
import {
  CreateAdvanceDto,
  PaySalariesDto,
  PreviewAdvanceDto,
  QueryAdvancesDto,
  SetAdjustmentDto,
} from './dto/salary.dto';
import { HrController } from './hr-controller.decorator';
import { SalaryService } from './salary.service';

@HrController('salary', 'HR: Salary')
export class SalaryController {
  constructor(
    private readonly salary: SalaryService,
    private readonly advances: AdvancesService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'One month: each worker with their payslip and payment',
    description:
      'Paid slips are as they were that day. The others are worked out now from attendance, leave, overtime and advances.',
  })
  findMonth(
    @Query() { month }: MonthQueryDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.salary.findMonth(month, companyId);
  }

  @Put('adjustments')
  @ApiOperation({ summary: 'Bonus or cut for one month; both 0 removes it' })
  @ApiResponse({ status: 409, description: 'That month is paid already' })
  setAdjustment(
    @Body() dto: SetAdjustmentDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.salary.setAdjustment(dto, companyId);
  }

  @Post('payments')
  @ApiOperation({
    summary: 'Mark one or many workers as paid',
    description: 'Writes down that the money was given. It sends no money.',
  })
  @ApiResponse({
    status: 409,
    description: 'Already paid, or the pay changed. Nobody is saved then',
  })
  pay(
    @Body() dto: PaySalariesDto,
    @CurrentCompany() companyId: string,
    @CurrentUser('sub') userId: string,
  ) {
    return this.salary.pay(dto, companyId, userId);
  }

  @Delete('payments/:id')
  @ApiOperation({ summary: 'Mark as not paid; the pay is worked out again' })
  undoPayment(@Param('id') id: string, @CurrentCompany() companyId: string) {
    return this.salary.undoPayment(id, companyId);
  }

  // ─── ADVANCES AND LOANS ─────────────────────────────────────────────────

  @Get('advances')
  @ApiOperation({ summary: 'Advances and loans with what is still owed' })
  findAdvances(
    @Query() { employeeId }: QueryAdvancesDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.advances.findAll(companyId, employeeId);
  }

  @Get('advances/preview')
  @ApiOperation({
    summary: 'How much of a salary advance that month can return',
    description:
      'For the form, before saving. Daily staff: only the days worked so far are known.',
  })
  previewAdvance(
    @Query() dto: PreviewAdvanceDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.advances.preview(dto, companyId);
  }

  @Post('advances')
  @ApiOperation({
    summary: 'Give an advance (one cut) or a loan (monthly cuts)',
  })
  @ApiResponse({ status: 409, description: 'The first month is paid already' })
  createAdvance(
    @Body() dto: CreateAdvanceDto,
    @CurrentCompany() companyId: string,
    @CurrentUser('sub') userId: string,
  ) {
    return this.advances.create(dto, companyId, userId);
  }

  @Delete('advances/:id')
  @ApiOperation({ summary: 'Delete one entered by mistake' })
  @ApiResponse({ status: 409, description: 'Part of it is returned already' })
  removeAdvance(@Param('id') id: string, @CurrentCompany() companyId: string) {
    return this.advances.remove(id, companyId);
  }
}
