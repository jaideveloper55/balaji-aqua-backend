import { ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentMode } from '@prisma/client';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsNumber,
  IsString,
  Min,
  ValidateIf,
} from 'class-validator';

export class UpdatePaymentDto {
  @ApiPropertyOptional({
    description:
      'Also correct the linked sale total to this payment amount and mark it paid. Only for regular invoices with one receipt and no on-account allocations. Quantities and stock stay unchanged.',
    default: false,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  adjustInvoiceTotal?: boolean;

  @ApiPropertyOptional({ minimum: 0.01 })
  @ValidateIf((_, value) => value !== undefined)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount?: number;

  @ApiPropertyOptional({ enum: PaymentMode })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(PaymentMode)
  paymentMode?: PaymentMode;

  @ApiPropertyOptional({ nullable: true })
  @ValidateIf((_, value) => value != null)
  @IsString()
  referenceId?: string | null;

  @ApiPropertyOptional({ nullable: true })
  @ValidateIf((_, value) => value != null)
  @IsString()
  notes?: string | null;

  @ApiPropertyOptional({ description: 'Corrected payment date (ISO 8601)' })
  @ValidateIf((_, value) => value !== undefined)
  @IsDateString()
  paymentDate?: string;
}
