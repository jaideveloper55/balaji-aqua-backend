import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { AdvancesService } from './advances.service';
import { AttendanceController } from './attendance.controller';
import { AttendanceService } from './attendance.service';
import { EmployeesController } from './employees.controller';
import { EmployeesService } from './employees.service';
import { LeavesController } from './leaves.controller';
import { LeavesService } from './leaves.service';
import { OvertimeService } from './overtime.service';
import { SalaryController } from './salary.controller';
import { SalaryService } from './salary.service';

/** Employees, leave, attendance and salary. One module, as pay is worked out from all of them. */
@Module({
  imports: [PrismaModule],
  controllers: [
    EmployeesController,
    LeavesController,
    AttendanceController,
    SalaryController,
  ],
  providers: [
    EmployeesService,
    LeavesService,
    AttendanceService,
    OvertimeService,
    SalaryService,
    AdvancesService,
  ],
})
export class HrModule {}
