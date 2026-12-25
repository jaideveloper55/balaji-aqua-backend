import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { JarEntryType } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { DAY_REGEX } from '../../delivery-orders/dto/create-delivery-order.dto';
import { Trim, Upper } from '../../production/dto/transforms';

export const ENTRY_TYPES = Object.values(JarEntryType).map((t) =>
  t.toLowerCase(),
);

/** Optional whole number of jars, 0 to 99,999. */
const JarCount = (description: string) => (target: object, key: string) => {
  ApiPropertyOptional({ minimum: 0, maximum: 99_999, description })(
    target,
    key,
  );
  IsOptional()(target, key);
  IsInt()(target, key);
  Min(0)(target, key);
  Max(99_999)(target, key);
};

export class JarEntryDto {
  @ApiProperty({ enum: ENTRY_TYPES })
  @Upper()
  @IsEnum(JarEntryType, {
    message: `type must be one of: ${ENTRY_TYPES.join(', ')}`,
  })
  type!: JarEntryType;

  @ApiProperty({ example: '2026-12-25', description: 'Not in the future' })
  @Matches(DAY_REGEX, { message: 'date must be YYYY-MM-DD' })
  date!: string;

  @JarCount('Visit: full jars given')
  given?: number;

  @JarCount('Visit: empties collected')
  collected?: number;

  @JarCount('Damaged, lost or added: how many')
  quantity?: number;

  @ApiPropertyOptional({
    description: 'Needed for a visit. Leave out if it happened in the plant',
  })
  @IsOptional()
  @IsString()
  customerId?: string;

  @ApiPropertyOptional({ description: 'Visit: the delivery boy' })
  @IsOptional()
  @IsString()
  driverId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(150)
  notes?: string;
}

export class CreateJarEntriesDto {
  @ApiProperty({
    type: [JarEntryDto],
    description: 'Saved together: all of them or none',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => JarEntryDto)
  entries!: JarEntryDto[];
}
