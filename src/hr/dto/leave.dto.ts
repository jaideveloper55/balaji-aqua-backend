import { ApiProperty } from '@nestjs/swagger';
import { LeaveStatus, LeaveType } from '@prisma/client';
import { IsString } from 'class-validator';
import { Day, OneOf, Text } from './fields';

export class CreateLeaveDto {
  @ApiProperty()
  @IsString()
  employeeId!: string;

  @OneOf(LeaveType)
  type!: LeaveType;

  @Day('First day')
  from!: string;

  @Day('Last day, included')
  to!: string;

  @Text('Family function', 200)
  reason!: string;
}

export class SetLeaveStatusDto {
  @OneOf(LeaveStatus, 'pending undoes the decision')
  status!: LeaveStatus;
}
