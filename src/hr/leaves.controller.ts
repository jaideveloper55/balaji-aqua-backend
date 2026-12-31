import { Body, Get, Param, Patch, Post } from '@nestjs/common';
import { ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { CurrentCompany } from 'src/common/guards/current-company.decorator';
import { CreateLeaveDto, SetLeaveStatusDto } from './dto/leave.dto';
import { HrController } from './hr-controller.decorator';
import { LeavesService } from './leaves.service';

@HrController('leaves', 'HR: Leave')
export class LeavesController {
  constructor(private readonly service: LeavesService) {}

  @Get()
  @ApiOperation({ summary: 'Waiting ones first, then the 300 newest' })
  findAll(@CurrentCompany() companyId: string) {
    return this.service.findAll(companyId);
  }

  @Post()
  @ApiOperation({ summary: 'Ask for leave; it waits for approval' })
  @ApiResponse({ status: 409, description: 'Already has leave on these days' })
  create(
    @Body() dto: CreateLeaveDto,
    @CurrentCompany() companyId: string,
    @CurrentUser('sub') userId: string,
  ) {
    return this.service.create(dto, companyId, userId);
  }

  @Patch(':id/status')
  @ApiOperation({
    summary: 'Approve, reject or undo',
    description:
      'Approving marks the working days as leave in Attendance and takes them from the balance (not for unpaid leave). Days already marked present or half day stay.',
  })
  @ApiResponse({ status: 409, description: 'The days have another leave now' })
  setStatus(
    @Param('id') id: string,
    @Body() dto: SetLeaveStatusDto,
    @CurrentCompany() companyId: string,
    @CurrentUser('sub') userId: string,
  ) {
    return this.service.setStatus(id, dto.status, companyId, userId);
  }
}
