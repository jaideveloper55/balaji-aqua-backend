import { ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';
import { CreateDeliveryOrderDto } from './create-delivery-order.dto';

// Every field optional. Send `null` for slotFrom/slotTo/assignedToId/note to clear them.
export class UpdateDeliveryOrderDto extends PartialType(
  OmitType(CreateDeliveryOrderDto, ['clientRequestId'] as const),
) {}

export class AssignDeliveryOrderDto {
  @ApiPropertyOptional({
    nullable: true,
    description: 'Delivery boy user ID, or null to un-assign',
  })
  @IsOptional()
  @IsString()
  assignedToId?: string | null;
}
