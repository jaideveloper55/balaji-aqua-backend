import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TelegramService } from './telegram.service';
import { NotificationService } from './notification.service';
import { PushService } from './push.service';
import { PrismaModule } from '../prisma/prisma.module';

@Module({
  imports: [ConfigModule, PrismaModule],
  providers: [TelegramService, NotificationService, PushService],
  exports: [TelegramService, NotificationService, PushService],
})
export class NotificationsModule {}
