import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AttendanceStatus, OvertimeStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsObject,
  IsString,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { TIME_REGEX } from '../../delivery-orders/dto/create-delivery-order.dto';
import {
  CanOmit,
  Day,
  Month,
  OneOf,
  OptionalText,
  Text,
  TwoDecimals,
} from './fields';

export class MonthQueryDto {
  @Month()
  month!: string;
}

const TIME = { pattern: TIME_REGEX, message: '$property must be HH:mm (24h)' };

export class MarkDto {
  @OneOf(AttendanceStatus)
  status!: AttendanceStatus;

  /** Leave out both times to get the usual ones for the status. */
  @OptionalText('09:05', 5, TIME)
  checkIn?: string | null;

  /** Empty = stayed to the end of the shift. */
  @OptionalText('13:00', 5, TIME)
  checkOut?: string | null;

  @OptionalText('Bus was late', 200)
  note?: string | null;
}

export class SetMarksDto {
  @Day()
  date!: string;

  @ApiProperty({ type: [String], description: 'They all get the same mark' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsString({ each: true })
  employeeIds!: string[];

  @ApiProperty({ type: MarkDto, nullable: true, description: 'null removes' })
  @ValidateIf((dto: SetMarksDto) => dto.mark !== null)
  @IsObject()
  @ValidateNested()
  @Type(() => MarkDto)
  mark!: MarkDto | null;

  @ApiPropertyOptional({
    description: 'For "mark the rest present": skips workers already marked',
  })
  @CanOmit()
  @IsBoolean()
  onlyUnmarked?: boolean;
}

export class CreateOvertimeDto {
  @ApiProperty()
  @IsString()
  employeeId!: string;

  @Day('Not in the future')
  date!: string;

  @ApiProperty({ example: 2.5, minimum: 0.5, maximum: 12 })
  @TwoDecimals()
  @Min(0.5)
  @Max(12)
  hours!: number;

  @Text('Late delivery for a function order', 200)
  reason!: string;
}

// "paid" is left out on purpose: only paying the salary sets it
const DECISIONS = {
  PENDING: OvertimeStatus.PENDING,
  APPROVED: OvertimeStatus.APPROVED,
  REJECTED: OvertimeStatus.REJECTED,
};

export class SetOvertimeStatusDto {
  @OneOf(DECISIONS, 'pending undoes the decision')
  status!: OvertimeStatus;
}
