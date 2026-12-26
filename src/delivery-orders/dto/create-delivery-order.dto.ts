import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export const DAY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
export const TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

export class DeliveryOrderItemDto {
  @ApiProperty({ example: 'clx123abc' })
  @IsString()
  productId!: string;

  @ApiProperty({ example: 10, minimum: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10000)
  quantity!: number;
}

export class CreateDeliveryOrderDto {
  @ApiPropertyOptional({
    description: 'Made by the app, once per order. Repeats return that order.',
  })
  @IsOptional()
  @IsUUID()
  clientRequestId?: string;

  @ApiProperty({ description: 'Registered customer ID' })
  @IsString()
  customerId!: string;

  @ApiProperty({ example: '2026-12-18', description: 'India calendar day' })
  @Matches(DAY_REGEX, { message: 'deliveryDate must be YYYY-MM-DD' })
  deliveryDate!: string;

  @ApiPropertyOptional({
    example: '09:00',
    description: 'Omit both for "any time"',
  })
  @IsOptional()
  @Matches(TIME_REGEX, { message: 'slotFrom must be HH:mm (24h)' })
  slotFrom?: string;

  @ApiPropertyOptional({ example: '11:00' })
  @IsOptional()
  @Matches(TIME_REGEX, { message: 'slotTo must be HH:mm (24h)' })
  slotTo?: string;

  @ApiPropertyOptional({
    description: 'Delivery boy user ID; omit to assign later',
  })
  @IsOptional()
  @IsString()
  assignedToId?: string;

  @ApiPropertyOptional({
    nullable: true,
    description: "Omit for the customer's usual route; null for no route",
  })
  @IsOptional()
  @IsString()
  routeId?: string | null;

  @ApiPropertyOptional({ example: 'Ring the bell twice' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @ApiProperty({ type: [DeliveryOrderItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => DeliveryOrderItemDto)
  items!: DeliveryOrderItemDto[];
}
