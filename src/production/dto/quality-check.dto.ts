import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { DAY_REGEX } from '../../delivery-orders/dto/create-delivery-order.dto';
import {
  READING_LIMITS,
  ReadingKey,
  Readings,
  SAFE_RANGES,
} from '../production.constants';
import { Trim, Upper } from './transforms';

/** Required reading. Unsafe values are fine (the check just fails); impossible ones are not. */
const Reading = () => (target: object, key: string) => {
  const { min, max } = SAFE_RANGES[key as ReadingKey];
  const limit = READING_LIMITS[key as ReadingKey];
  ApiProperty({
    minimum: 0,
    maximum: limit,
    description: `Safe: ${min}–${max}`,
  })(target, key);
  IsNumber({ maxDecimalPlaces: 3 })(target, key);
  Min(0)(target, key);
  Max(limit)(target, key);
};

export class CreateQualityCheckDto implements Readings {
  @ApiProperty({
    example: 'BATCH-2026-0143',
    description: 'A completed batch',
  })
  @Upper()
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  batchNo!: string;

  @ApiProperty({ example: '2026-12-24', description: 'Test day, not future' })
  @Matches(DAY_REGEX, { message: 'date must be YYYY-MM-DD' })
  date!: string;

  @Reading() tds!: number;
  @Reading() ph!: number;
  @Reading() temperature!: number;
  @Reading() hardness!: number;
  @Reading() chlorine!: number;

  @ApiProperty({ example: 'Dr. Anand' })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  inspector!: string;

  @ApiPropertyOptional({ description: 'Send "" to clear' })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(200)
  remarks?: string;
}

// Every field optional; the result is worked out again from the merged readings.
export class UpdateQualityCheckDto extends PartialType(CreateQualityCheckDto) {}
