import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export const CUSTOMER_FILTERS = ['all', 'dues', 'jars'] as const;
export type CustomerFilter = (typeof CUSTOMER_FILTERS)[number];

export class QueryMobileCustomersDto {
  @ApiPropertyOptional({ description: 'Name, area or phone' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ enum: CUSTOMER_FILTERS, default: 'all' })
  @IsOptional()
  @IsIn(CUSTOMER_FILTERS)
  filter?: CustomerFilter = 'all';

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 30 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 30;
}
