import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AdvanceType, SalaryPaymentMode } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';
import { CanOmit, Day, Month, OneOf, OptionalText, Rupees } from './fields';

/** Bonus or cut for one month. Both 0 removes it. */
export class SetAdjustmentDto {
  @ApiProperty()
  @IsString()
  employeeId!: string;

  @Month()
  month!: string;

  @Rupees(1000)
  bonus!: number;

  @Rupees(0)
  cut!: number;

  /** Needed with a bonus or cut; it shows on the payslip. */
  @OptionalText('Pongal bonus', 200)
  note?: string | null;
}

export class SalaryPaymentDto {
  @ApiProperty()
  @IsString()
  employeeId!: string;

  @OneOf(SalaryPaymentMode)
  mode!: SalaryPaymentMode;

  /** The slip's `net` you showed. Refused if the pay has changed since. */
  @Rupees(16500)
  amount!: number;
}

export class PaySalariesDto {
  @Month('Not a month still to come')
  month!: string;

  @ApiProperty({
    type: [SalaryPaymentDto],
    description: 'One worker or many. Saves all of them or none',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ArrayUnique((p: SalaryPaymentDto) => p.employeeId)
  @ValidateNested({ each: true })
  @Type(() => SalaryPaymentDto)
  payments!: SalaryPaymentDto[];
}

export class QueryAdvancesDto {
  @ApiPropertyOptional({ description: 'Only this worker' })
  @IsOptional()
  @IsString()
  employeeId?: string;
}

export class PreviewAdvanceDto {
  @ApiProperty()
  @IsString()
  employeeId!: string;

  @Rupees(2000, 1)
  amount!: number;

  @Month('The salary it would be cut from')
  startMonth!: string;
}

export class CreateAdvanceDto extends PreviewAdvanceDto {
  @OneOf(AdvanceType, 'salary: cut in full once. loan: a little every month')
  type!: AdvanceType;

  /** Loans only. */
  @CanOmit()
  @Rupees(1000, 1)
  monthly?: number;

  @Day('Not in the future')
  givenOn!: string;

  /** Needed for a loan. */
  @OptionalText('Medical', 200)
  reason?: string | null;
}
