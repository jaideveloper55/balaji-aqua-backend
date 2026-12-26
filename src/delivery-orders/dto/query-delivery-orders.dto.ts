import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { DeliveryOrderStatus } from '@prisma/client';
import { DAY_REGEX } from './create-delivery-order.dto';

// Read the RAW query value: implicit conversion would turn "false" into true.
const toBool = ({
  obj,
  key,
}: {
  obj: Record<string, unknown>;
  key: string;
}) => {
  const v = obj[key];
  return v === true || v === 'true' || v === '1';
};

export class QueryDeliveryOrdersDto {
  @ApiPropertyOptional({ description: 'Order no., customer name or phone' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ enum: DeliveryOrderStatus })
  @IsOptional()
  @IsEnum(DeliveryOrderStatus)
  status?: DeliveryOrderStatus;

  @ApiPropertyOptional({ description: 'Delivery boy user ID' })
  @IsOptional()
  @IsString()
  assignedToId?: string;

  @ApiPropertyOptional({ description: 'Only orders on this route' })
  @IsOptional()
  @IsString()
  routeId?: string;

  @ApiPropertyOptional({ description: 'Only orders with no delivery boy' })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  unassigned?: boolean;

  @ApiPropertyOptional({
    description:
      'Only pending orders that are overdue (earlier day) or late (today, slot ended)',
  })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  needsAction?: boolean;

  @ApiPropertyOptional({ example: '2026-12-17' })
  @IsOptional()
  @Matches(DAY_REGEX, { message: 'dateFrom must be YYYY-MM-DD' })
  dateFrom?: string;

  @ApiPropertyOptional({ example: '2026-12-17' })
  @IsOptional()
  @Matches(DAY_REGEX, { message: 'dateTo must be YYYY-MM-DD' })
  dateTo?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}

export class DeliveryOptionsQueryDto {
  @ApiPropertyOptional({
    description: "Price products at this customer's own rates",
  })
  @IsOptional()
  @IsString()
  customerId?: string;
}
