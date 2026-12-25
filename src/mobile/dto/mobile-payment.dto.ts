import { ApiProperty } from '@nestjs/swagger';
import { IsNumber, Min } from 'class-validator';

// Any mix of cash and UPI. What is not paid stays on the customer's dues.
export class MobilePaymentDto {
  @ApiProperty({ example: 300 })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  cash!: number;

  @ApiProperty({ example: 200 })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  upi!: number;
}
