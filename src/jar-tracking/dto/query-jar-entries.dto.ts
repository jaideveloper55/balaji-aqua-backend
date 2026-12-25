import { ApiPropertyOptional } from '@nestjs/swagger';
import { JarEntryType } from '@prisma/client';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { DAY_REGEX } from '../../delivery-orders/dto/create-delivery-order.dto';
import { Trim, Upper } from '../../production/dto/transforms';
import { ENTRY_TYPES } from './create-jar-entries.dto';

export class QueryJarEntriesDto {
  @ApiPropertyOptional({ description: 'Customer, driver or note' })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ enum: ENTRY_TYPES })
  @IsOptional()
  @Upper()
  @IsEnum(JarEntryType, {
    message: `type must be one of: ${ENTRY_TYPES.join(', ')}`,
  })
  type?: JarEntryType;

  @ApiPropertyOptional({ example: '2026-12-01' })
  @IsOptional()
  @Matches(DAY_REGEX, { message: 'dateFrom must be YYYY-MM-DD' })
  dateFrom?: string;

  @ApiPropertyOptional({ example: '2026-12-31' })
  @IsOptional()
  @Matches(DAY_REGEX, { message: 'dateTo must be YYYY-MM-DD' })
  dateTo?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number = 1;

  // High enough for the PDF export to fetch in one call
  @ApiPropertyOptional({ default: 10, maximum: 1000 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  limit?: number = 10;
}
