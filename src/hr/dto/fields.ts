import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { DAY_REGEX } from '../../delivery-orders/dto/create-delivery-order.dto';
import { Trim, Upper } from '../../production/dto/transforms';

// Field types the HR forms share. In messages, $property is the field's name.

const MONTH_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_RUPEES = 10_000_000;

/** Can be left out, but not null. (IsOptional would let null through to the database.) */
export const CanOmit = () =>
  applyDecorators(
    ApiPropertyOptional(), // on top of the type below it, so the docs say "optional"
    ValidateIf((_, value: unknown) => value !== undefined),
  );

/** "" becomes null, which clears the field. */
const EmptyToNull = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() || null : value,
  );

/** Text that must be there. */
export const Text = (example: string, max = 100) =>
  applyDecorators(
    ApiProperty({ example, maxLength: max }),
    Trim(),
    IsString(),
    IsNotEmpty(),
    MaxLength(max),
  );

/** Text that may be missing. Send "" or null to clear it. */
export const OptionalText = (
  example: string,
  max = 100,
  format?: { pattern: RegExp; message: string },
) =>
  applyDecorators(
    ApiPropertyOptional({
      type: String,
      nullable: true,
      example,
      maxLength: max,
    }),
    EmptyToNull(),
    IsOptional(),
    IsString(),
    MaxLength(max),
    ...(format ? [Matches(format.pattern, { message: format.message })] : []),
  );

/** India calendar day. */
export const Day = (description?: string) =>
  applyDecorators(
    ApiProperty({ example: '2026-12-31', description }),
    Matches(DAY_REGEX, { message: '$property must be YYYY-MM-DD' }),
  );

/** Day that may be missing. Send "" or null to clear it. */
export const OptionalDay = (description?: string) =>
  applyDecorators(
    ApiPropertyOptional({
      type: String,
      nullable: true,
      example: '2026-12-31',
      description,
    }),
    EmptyToNull(),
    IsOptional(),
    Matches(DAY_REGEX, { message: '$property must be YYYY-MM-DD' }),
  );

export const Month = (description?: string) =>
  applyDecorators(
    ApiProperty({ example: '2026-12', description }),
    Matches(MONTH_REGEX, { message: '$property must be YYYY-MM' }),
  );

/** The API speaks lower-case ("half_day"), like the frontend; the database upper-case. */
export const OneOf = (values: Record<string, string>, description?: string) => {
  const names = Object.values(values).map((v) => v.toLowerCase());
  return applyDecorators(
    ApiProperty({ enum: names, description }),
    Upper(),
    IsEnum(values, {
      message: `$property must be one of: ${names.join(', ')}`,
    }),
  );
};

export const TwoDecimals = () =>
  IsNumber(
    { maxDecimalPlaces: 2 },
    { message: '$property must be a number with at most 2 decimals' },
  );

/** A rate: paise allowed. */
export const Rate = (example: number, min = 0) =>
  applyDecorators(
    ApiProperty({ example, minimum: min }),
    TwoDecimals(),
    Min(min),
    Max(MAX_RUPEES),
  );

/** An amount: whole rupees, like every line of a payslip. */
export const Rupees = (example: number, min = 0) =>
  applyDecorators(
    ApiProperty({ example, minimum: min }),
    IsInt({ message: '$property must be in whole rupees' }),
    Min(min),
    Max(MAX_RUPEES),
  );
