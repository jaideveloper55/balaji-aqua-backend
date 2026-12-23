import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  ProductionShift,
  ProductionStatus,
  QualityResult,
} from '@prisma/client';
import { DAY_REGEX } from '../../delivery-orders/dto/create-delivery-order.dto';
import { RESULTS, SHIFTS, STATUSES, Trim, Upper } from './transforms';

/** Filters shared by the list and the export. */
export class BatchFilterDto {
  @ApiPropertyOptional({ description: 'Batch no., product or operator' })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ enum: STATUSES })
  @IsOptional()
  @Upper()
  @IsEnum(ProductionStatus, {
    message: `status must be one of: ${STATUSES.join(', ')}`,
  })
  status?: ProductionStatus;

  @ApiPropertyOptional({ enum: SHIFTS })
  @IsOptional()
  @Upper()
  @IsEnum(ProductionShift, {
    message: `shift must be one of: ${SHIFTS.join(', ')}`,
  })
  shift?: ProductionShift;

  @ApiPropertyOptional({ enum: RESULTS })
  @IsOptional()
  @Upper()
  @IsEnum(QualityResult, {
    message: `quality must be one of: ${RESULTS.join(', ')}`,
  })
  quality?: QualityResult;

  @ApiPropertyOptional({ example: '2026-12-01' })
  @IsOptional()
  @Matches(DAY_REGEX, { message: 'dateFrom must be YYYY-MM-DD' })
  dateFrom?: string;

  @ApiPropertyOptional({ example: '2026-12-31' })
  @IsOptional()
  @Matches(DAY_REGEX, { message: 'dateTo must be YYYY-MM-DD' })
  dateTo?: string;
}

export class QueryBatchesDto extends BatchFilterDto {
  @ApiPropertyOptional({ enum: ['date', 'costPerUnit'], default: 'date' })
  @IsOptional()
  @IsIn(['date', 'costPerUnit'])
  sortBy?: 'date' | 'costPerUnit' = 'date';

  @ApiPropertyOptional({ enum: ['asc', 'desc'], default: 'desc' })
  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortOrder?: 'asc' | 'desc' = 'desc';

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20, maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}

export class QueryQualityChecksDto {
  @ApiPropertyOptional({ description: 'Only the checks of this batch' })
  @IsOptional()
  @Upper()
  @IsString()
  @MaxLength(40)
  batchNo?: string;

  @ApiPropertyOptional({ enum: ['pass', 'fail'] })
  @IsOptional()
  @Upper()
  @IsIn([QualityResult.PASS, QualityResult.FAIL], {
    message: 'result must be pass or fail',
  })
  result?: QualityResult;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20, maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}

export class OverviewQueryDto {
  @ApiPropertyOptional({
    default: 7,
    minimum: 2,
    maximum: 90,
    description: 'Days in the trend chart, ending today',
  })
  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(90)
  days?: number = 7;
}
