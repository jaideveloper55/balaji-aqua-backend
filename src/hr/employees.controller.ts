import { Body, Get, Param, Patch, Post } from '@nestjs/common';
import { ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CurrentCompany } from 'src/common/guards/current-company.decorator';
import { CreateEmployeeDto, UpdateEmployeeDto } from './dto/employee.dto';
import { EmployeesService } from './employees.service';
import { HrController } from './hr-controller.decorator';

@HrController('employees', 'HR: Employees')
export class EmployeesController {
  constructor(private readonly service: EmployeesService) {}

  @Get()
  @ApiOperation({
    summary: 'All workers, also those who left. Bank and ID numbers are masked',
  })
  findAll(@CurrentCompany() companyId: string) {
    return this.service.findAll(companyId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One worker, numbers in full. For the edit form' })
  findOne(@Param('id') id: string, @CurrentCompany() companyId: string) {
    return this.service.findOne(id, companyId);
  }

  @Post()
  @ApiOperation({ summary: 'Add a worker; they get the next EMP code' })
  @ApiResponse({ status: 409, description: 'Phone already used' })
  create(@Body() dto: CreateEmployeeDto, @CurrentCompany() companyId: string) {
    return this.service.create(dto, companyId);
  }

  @Patch(':id')
  @ApiOperation({
    summary: 'Change details or pay, mark as left, or bring back',
    description: 'New pay counts for every month that is not paid yet.',
  })
  @ApiResponse({ status: 409, description: 'Phone already used' })
  update(
    @Param('id') id: string,
    @Body() dto: UpdateEmployeeDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.service.update(id, dto, companyId);
  }
}
