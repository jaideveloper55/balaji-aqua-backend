import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Trim } from '../../production/dto/transforms';

export class DeliveredLineDto {
  @ApiProperty()
  @IsString()
  productId!: string;

  @ApiProperty({
    description: 'What was actually handed over (0 = none of this item)',
  })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10000)
  quantity!: number;
}

export class DeliverOrderDto {
  @ApiPropertyOptional({
    type: [DeliveredLineDto],
    description:
      'Only if the customer took a different quantity. Omit = as ordered.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => DeliveredLineDto)
  items?: DeliveredLineDto[];

  @ApiPropertyOptional({ default: false, description: 'Add GST to the bill' })
  @IsOptional()
  @IsBoolean()
  gstEnabled?: boolean;
}

export class CancelDeliveryOrderDto {
  @ApiProperty({ example: 'Hotel closed for the day' })
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  reason!: string;
}

export class FailedDeliveryDto {
  @ApiProperty({ example: 'Shop closed' })
  @Trim()
  @IsString()
  @MinLength(3)
  @MaxLength(100)
  reason!: string;
}
