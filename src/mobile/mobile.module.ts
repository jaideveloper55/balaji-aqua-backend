import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { BillingModule } from '../billing/billing.module';
import { DeliveryOrdersModule } from '../delivery-orders/delivery-orders.module';
import { MobileBillsService } from './mobile-bills.service';
import { MobileController } from './mobile.controller';
import { MobileService } from './mobile.service';

// Routes made for the delivery app.
@Module({
  imports: [PrismaModule, BillingModule, DeliveryOrdersModule],
  controllers: [MobileController],
  providers: [MobileService, MobileBillsService],
})
export class MobileModule {}
