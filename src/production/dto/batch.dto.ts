import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { ProductionShift } from '@prisma/client';
import { DAY_REGEX } from '../../delivery-orders/dto/create-delivery-order.dto';
import { CostSplit, PRODUCT_NAMES } from '../production.constants';
import { SHIFTS, Trim, Upper } from './transforms';

const MAX_UNITS = 1_000_000;
const MAX_LITRES = 10_000_000;
const MAX_RUPEES = 100_000_000;

/** Optional rupee amount: 0 or more, paise allowed. */
const Rupees = () => (target: object, key: string) => {
  ApiPropertyOptional({ example: 5000, minimum: 0 })(target, key);
  IsOptional()(target, key);
  IsNumber({ maxDecimalPlaces: 2 })(target, key);
  Min(0)(target, key);
  Max(MAX_RUPEES)(target, key);
};

export class BatchCostsDto implements Partial<CostSplit> {
  @Rupees() rawWater?: number;
  @Rupees() electricity?: number;
  @Rupees() labor?: number;
  @Rupees() packaging?: number;
  @Rupees() chemicals?: number;
  @Rupees() maintenance?: number;
  @Rupees() others?: number;
}

export class CreateBatchDto {
  @ApiPropertyOptional({
    example: 'BATCH-2026-0143',
    description: 'Omit to get the next free number',
  })
  @IsOptional()
  @Upper()
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  batchNo?: string;

  @ApiProperty({ example: '2026-12-24', description: 'India calendar day' })
  @Matches(DAY_REGEX, { message: 'date must be YYYY-MM-DD' })
  date!: string;

  @ApiProperty({ enum: PRODUCT_NAMES })
  @IsIn(PRODUCT_NAMES)
  product!: string;

  @ApiProperty({ enum: SHIFTS })
  @Upper()
  @IsEnum(ProductionShift, {
    message: `shift must be one of: ${SHIFTS.join(', ')}`,
  })
  shift!: ProductionShift;

  @ApiProperty({ example: 'Ramesh Kumar' })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  operator!: string;

  @ApiProperty({ example: 500, minimum: 1 })
  @IsInt()
  @Min(1)
  @Max(MAX_UNITS)
  targetUnits!: number;

  @ApiProperty({
    example: 10000,
    description: 'Water going in. Must cover the target while running.',
  })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_LITRES)
  inputLitres!: number;

  @ApiPropertyOptional({
    type: BatchCostsDto,
    description: 'Cost split; totalCost is worked out from it',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => BatchCostsDto)
  costs?: BatchCostsDto;

  @ApiPropertyOptional({
    example: 21450,
    description: 'Use when there is no split. The difference goes to "others".',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_RUPEES)
  totalCost?: number;

  // ── Results: normally filled in later, by an edit or on completion ──

  @ApiPropertyOptional({ example: 487, default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_UNITS)
  producedUnits?: number;

  @ApiPropertyOptional({ example: 13, default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_UNITS)
  wastageUnits?: number;

  @ApiPropertyOptional({
    example: 9740,
    default: 0,
    description: "Water filled. Can't be more than inputLitres.",
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_LITRES)
  outputLitres?: number;

  @ApiPropertyOptional({ description: 'Send "" to clear' })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(200)
  remarks?: string;
}

// Every field optional; what you leave out stays as it is.
export class UpdateBatchDto extends PartialType(CreateBatchDto) {}

export class CompleteBatchDto {
  @ApiPropertyOptional({
    description: 'Default: units already recorded, else the target',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_UNITS)
  producedUnits?: number;

  @ApiPropertyOptional({ description: 'Default: units already recorded' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_UNITS)
  wastageUnits?: number;

  @ApiPropertyOptional({
    description: 'Default: litres already recorded, else units × litres each',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_LITRES)
  outputLitres?: number;
}

export class HaltBatchDto {
  @ApiProperty({ example: 'RO membrane failure' })
  @Trim()
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  reason!: string;
}
