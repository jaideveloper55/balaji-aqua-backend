import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { Trim } from '../../production/dto/transforms';

export class CreateDeliveryRouteDto {
  @ApiProperty({ example: 'Anna Nagar Morning' })
  @Trim()
  @IsString()
  @IsNotEmpty({ message: 'Please enter a route name' })
  @MaxLength(50)
  name!: string;

  @ApiPropertyOptional({
    nullable: true,
    description: 'Delivery boy user ID; null = nobody',
  })
  @IsOptional()
  @IsString()
  assignedToId?: string | null;

  @ApiProperty({ type: [String], description: 'Customers in delivery order' })
  @IsArray()
  @ArrayMinSize(1, { message: 'Add at least one customer' })
  @ArrayMaxSize(1000)
  @ArrayUnique({ message: 'A customer can be on a route only once' })
  @IsString({ each: true })
  customerIds!: string[];
}

/** Fields left out stay as they are. */
export class UpdateDeliveryRouteDto extends PartialType(
  CreateDeliveryRouteDto,
) {}
