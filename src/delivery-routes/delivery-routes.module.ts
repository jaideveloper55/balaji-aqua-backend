import { Module } from '@nestjs/common';
import { DeliveryOrdersModule } from '../delivery-orders/delivery-orders.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PrismaModule } from '../prisma/prisma.module';
import { DeliveryRoutesController } from './delivery-routes.controller';
import { DeliveryRoutesService } from './delivery-routes.service';

// Planned trips: which customers, in what order, and who delivers.
@Module({
  imports: [PrismaModule, DeliveryOrdersModule, NotificationsModule],
  controllers: [DeliveryRoutesController],
  providers: [DeliveryRoutesService],
})
export class DeliveryRoutesModule {}
