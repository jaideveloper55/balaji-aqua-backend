import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Gender, PayType, WorkType } from '@prisma/client';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { Upper } from '../../production/dto/transforms';
import { JOB_KEYS } from '../hr.constants';
import {
  CanOmit,
  Day,
  OneOf,
  OptionalDay,
  OptionalText,
  Rate,
  Text,
} from './fields';

const MOBILE = {
  pattern: /^[6-9]\d{9}$/,
  message: '$property must be a 10-digit mobile number',
};

export class CreateEmployeeDto {
  // ── Main: the only required part ──

  @Text('Suresh Murugan')
  name!: string;

  @ApiProperty({ example: '9876543210', description: 'One worker per number' })
  @Matches(MOBILE.pattern, { message: MOBILE.message })
  phone!: string;

  @ApiProperty({ enum: JOB_KEYS, description: 'It decides the department' })
  @IsIn(JOB_KEYS)
  job!: string;

  /** Job title. Empty = the position's own name. */
  @OptionalText('Senior Driver')
  designation?: string | null;

  /** Drivers only; dropped for everyone else. */
  @OptionalText('TN 09 AB 1234', 20)
  vehicle?: string | null;

  @CanOmit()
  @OneOf(WorkType, 'Default: full_time')
  workType?: WorkType;

  @Day()
  joinedOn!: string;

  @OneOf(PayType)
  payType!: PayType;

  /** ₹ a month, or ₹ a day. */
  @Rate(18000, 1)
  payRate!: number;

  // ── Personal ──

  @OptionalText('Murugan')
  fatherName?: string | null;

  @OptionalDay('Date of birth')
  dob?: string | null;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @OneOf(Gender)
  gender?: Gender | null;

  @OptionalText('O+', 10)
  bloodGroup?: string | null;

  @OptionalText('9876543211', 10, MOBILE)
  altPhone?: string | null;

  @OptionalText('suresh@example.com')
  @IsEmail({}, { message: 'email must be a full email address' })
  email?: string | null;

  @OptionalText('12 Gandhi Street, Coimbatore 641002', 300)
  address?: string | null;

  @OptionalText('Lakshmi')
  emergencyName?: string | null;

  @OptionalText('Wife', 50)
  emergencyRelation?: string | null;

  @OptionalText('9876543212', 10, MOBILE)
  emergencyPhone?: string | null;

  // ── Pay ──

  @CanOmit()
  @Rate(2000)
  hra?: number;

  @CanOmit()
  @Rate(1000)
  conveyance?: number;

  @CanOmit()
  @Rate(500)
  food?: number;

  @ApiPropertyOptional({ description: 'Cut provident fund, 12% of basic pay' })
  @CanOmit()
  @IsBoolean()
  pf?: boolean;

  @OptionalText('000011112222', 18, {
    pattern: /^\d{9,18}$/,
    message: 'bankAccount must have 9 to 18 digits',
  })
  bankAccount?: string | null;

  /** Needed with a bank account. */
  @Upper()
  @OptionalText('ABCD0123456', 11, {
    pattern: /^[A-Z]{4}0[A-Z0-9]{6}$/,
    message: 'ifsc must be the 11-character code, like ABCD0123456',
  })
  ifsc?: string | null;

  @OptionalText('suresh@upi', 100, {
    pattern: /^[\w.-]+@[\w.-]+$/,
    message: 'upiId must look like name@upi',
  })
  upiId?: string | null;

  /** Can be below 0 after too much paid leave. */
  @ApiPropertyOptional({ example: 12, description: 'Paid leave days left' })
  @CanOmit()
  @IsInt()
  @Min(-366)
  @Max(366)
  leaveBalance?: number;

  // ── Documents ──

  @OptionalText('111122223333', 12, {
    pattern: /^\d{12}$/,
    message: 'aadhaar must have 12 digits',
  })
  aadhaar?: string | null;

  @Upper()
  @OptionalText('ABCDE1234F', 10, {
    pattern: /^[A-Z]{5}\d{4}[A-Z]$/,
    message: 'pan must look like ABCDE1234F',
  })
  pan?: string | null;

  @OptionalText('TN09 20190012345', 30)
  licence?: string | null;

  @OptionalDay('Needed with a licence, to warn before it ends')
  licenceExpiry?: string | null;

  @ApiPropertyOptional({ description: 'Police check is done' })
  @CanOmit()
  @IsBoolean()
  policeVerified?: boolean;
}

/** Every field optional: what you leave out stays, "" or null clears it. */
export class UpdateEmployeeDto extends PartialType(CreateEmployeeDto, {
  skipNullProperties: false, // null is only fine where the field above allows it
}) {
  @OptionalDay('Left the job: last working day. null brings them back')
  leftOn?: string | null;
}
