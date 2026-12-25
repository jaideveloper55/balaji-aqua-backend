import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export const MOBILE_METHODS = ['CASH', 'UPI', 'CREDIT'] as const;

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

export class MobileBillPaymentDto {
  @ApiProperty({ enum: MOBILE_METHODS })
  @IsIn(MOBILE_METHODS)
  method!: (typeof MOBILE_METHODS)[number];

  @ApiProperty({ description: 'Received now. 0 for credit.' })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  amount!: number;
}

export class CreateMobileBillDto {
  @ApiProperty({
    description: 'Made by the phone, once per bill. Repeats return that bill.',
  })
  @IsUUID()
  clientRequestId!: string;

  @ApiProperty()
  @IsString()
  customerId!: string;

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

  @ApiProperty({ type: MobileBillPaymentDto })
  @ValidateNested()
  @Type(() => MobileBillPaymentDto)
  payment!: MobileBillPaymentDto;
}
