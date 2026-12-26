import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { MobilePaymentDto } from './mobile-payment.dto';

export class MobileBillItemDto {
  @ApiProperty()
  @IsString()
  productId!: string;

  @ApiProperty({ example: 2 })
  @IsInt()
  @Min(1)
  @Max(10000)
  qty!: number;
}

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class WalkInDto {
  @ApiProperty()
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Enter the customer name' })
  @MaxLength(80)
  name!: string;

  @ApiPropertyOptional({ example: '9876543210' })
  @IsOptional()
  @Matches(/^\d{10}$/, { message: 'The phone number must have 10 digits' })
  phone?: string;
}

export class CreateMobileBillDto {
  @ApiProperty({
    description: 'Made by the phone, once per bill. Repeats return that bill.',
  })
  @IsUUID()
  clientRequestId!: string;

  @ApiPropertyOptional({ description: 'Leave out for a walk-in bill' })
  @IsOptional()
  @IsString()
  customerId?: string;

  @ApiPropertyOptional({
    type: WalkInDto,
    description: 'A customer without an account. The bill must be fully paid.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => WalkInDto)
  walkIn?: WalkInDto;

  @ApiPropertyOptional({
    description: 'The delivery order this bill completes',
  })
  @IsOptional()
  @IsString()
  orderId?: string;

  @ApiProperty({ type: [MobileBillItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ArrayUnique((i: MobileBillItemDto) => i.productId, {
    message: 'Each product can be listed only once',
  })
  @ValidateNested({ each: true })
  @Type(() => MobileBillItemDto)
  items!: MobileBillItemDto[];

  @ApiProperty({
    description:
      'The total shown on the phone. Never used as the price: the bill is refused if the server gets a different total.',
  })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  expectedTotal!: number;

  @ApiProperty({ default: 0 })
  @IsInt()
  @Min(0)
  @Max(10000)
  jarsGiven!: number;

  @ApiProperty({ default: 0 })
  @IsInt()
  @Min(0)
  @Max(10000)
  jarsReturned!: number;

  @ApiProperty({ type: MobilePaymentDto, description: 'All 0 = credit' })
  @ValidateNested()
  @Type(() => MobilePaymentDto)
  payment!: MobilePaymentDto;

  @ApiPropertyOptional({
    example: '2027-01-25',
    description: 'Day the credit must be paid by. Ignored on a fully paid bill.',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Choose a valid due date' })
  @IsISO8601({ strict: true }, { message: 'Choose a valid due date' })
  dueDate?: string;
}
