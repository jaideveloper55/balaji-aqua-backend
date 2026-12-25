import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsString,
  IsUUID,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { MobilePaymentDto } from './mobile-payment.dto';

export class CreateMobileCollectionDto {
  @ApiProperty({
    description: 'Made by the phone, once per visit. Repeats return that one.',
  })
  @IsUUID()
  clientRequestId!: string;

  @ApiProperty()
  @IsString()
  customerId!: string;

  @ApiProperty({ type: MobilePaymentDto, description: 'All 0 = only jars' })
  @ValidateNested()
  @Type(() => MobilePaymentDto)
  payment!: MobilePaymentDto;

  @ApiProperty({ default: 0, description: 'Empty jars collected' })
  @IsInt()
  @Min(0)
  @Max(10000)
  jarsReturned!: number;
}
