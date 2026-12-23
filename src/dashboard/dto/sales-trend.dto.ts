import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsIn, IsOptional } from 'class-validator';
import type { TrendGroupBy } from '../sales-trend-buckets';

const GROUP_BY: TrendGroupBy[] = ['day', 'week', 'month'];

export class SalesTrendQueryDto {
  @ApiProperty({
    example: '2026-12-01',
    description: 'First business day of the chart (YYYY-MM-DD, India time).',
  })
  @IsDateString()
  dateFrom: string;

  @ApiProperty({
    example: '2026-12-18',
    description: 'Last business day of the chart, inclusive (YYYY-MM-DD).',
  })
  @IsDateString()
  dateTo: string;

  @ApiPropertyOptional({
    enum: GROUP_BY,
    description:
      'One point per day, week or month. Defaults to day up to 31 days, ' +
      'week up to 120 days, month beyond that.',
  })
  @IsOptional()
  @IsIn(GROUP_BY)
  groupBy?: TrendGroupBy;
}

export class SalesTrendPointDto {
  @ApiProperty({
    example: '2026-12-01',
    description: 'Bucket start (inclusive)',
  })
  from: string;

  @ApiProperty({ example: '2026-12-01', description: 'Bucket end (inclusive)' })
  to: string;

  @ApiProperty({
    example: 18400,
    description:
      'Total of invoices raised in the bucket, cancelled excluded (₹)',
  })
  billed: number;

  @ApiProperty({
    example: 12900,
    description: 'Payments received in the bucket, any mode (₹)',
  })
  collected: number;

  @ApiProperty({
    example: 31,
    description: 'Invoices raised, cancelled excluded',
  })
  invoices: number;
}

export class SalesTrendDto {
  @ApiProperty({ enum: GROUP_BY })
  groupBy: TrendGroupBy;

  @ApiProperty({ example: '2026-12-01' })
  from: string;

  @ApiProperty({ example: '2026-12-18' })
  to: string;

  @ApiProperty({
    type: [SalesTrendPointDto],
    description: 'Every bucket in the range, in order — empty ones are 0.',
  })
  points: SalesTrendPointDto[];
}
