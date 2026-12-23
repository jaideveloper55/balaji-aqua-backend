import { PartialType, OmitType } from '@nestjs/swagger';
import { CreateEventOrderDto } from './create-event-order.dto';

export class UpdateEventOrderDto extends PartialType(
  OmitType(CreateEventOrderDto, [
    'items',
    'advancePaid',
    'advancePaymentMode',
    // Only used when the advance is first recorded; not an EventOrder column.
    'advanceReferenceId',
  ] as const),
) {}
