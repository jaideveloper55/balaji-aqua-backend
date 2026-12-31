import { Body, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { CurrentCompany } from 'src/common/guards/current-company.decorator';
import { AttendanceService } from './attendance.service';
import {
  CreateOvertimeDto,
  MonthQueryDto,
  SetMarksDto,
  SetOvertimeStatusDto,
} from './dto/attendance.dto';
import { HrController } from './hr-controller.decorator';
import { OvertimeService } from './overtime.service';

@HrController('attendance', 'HR: Attendance')
export class AttendanceController {
  constructor(
    private readonly attendance: AttendanceService,
    private readonly overtime: OvertimeService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'One month: each worker with totals and daily marks',
    description: 'Serves both the day view and the month view.',
  })
  findMonth(
    @Query() { month }: MonthQueryDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.attendance.findMonth(month, companyId);
  }

  @Put()
  @ApiOperation({
    summary: 'Mark one or many workers for a day; `mark: null` removes it',
    description:
      'Returns only the marks saved now, so a bulk mark can be undone.',
  })
  setMarks(
    @Body() dto: SetMarksDto,
    @CurrentCompany() companyId: string,
    @CurrentUser('sub') userId: string,
  ) {
    return this.attendance.setMarks(dto, companyId, userId);
  }

  // ─── OVERTIME ───────────────────────────────────────────────────────────

  @Get('overtime')
  @ApiOperation({
    summary: 'Overtime of one month with what it pays, newest first',
  })
  findOvertime(
    @Query() { month }: MonthQueryDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.overtime.findMonth(month, companyId);
  }

  @Post('overtime')
  @ApiOperation({ summary: 'Add extra hours; they wait for approval' })
  @ApiResponse({ status: 409, description: 'That month is paid already' })
  createOvertime(
    @Body() dto: CreateOvertimeDto,
    @CurrentCompany() companyId: string,
    @CurrentUser('sub') userId: string,
  ) {
    return this.overtime.create(dto, companyId, userId);
  }

  @Patch('overtime/:id/status')
  @ApiOperation({
    summary: 'Approve, reject or undo. Only approved overtime is paid',
  })
  @ApiResponse({ status: 409, description: 'That month is paid already' })
  setOvertimeStatus(
    @Param('id') id: string,
    @Body() dto: SetOvertimeStatusDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.overtime.setStatus(id, dto.status, companyId);
  }
}
