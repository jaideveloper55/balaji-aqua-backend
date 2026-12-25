import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

// Which phones get a user's alerts.
@Injectable()
export class MobileDevicesService {
  constructor(private readonly prisma: PrismaService) {}

  /** A phone belongs to whoever signed in on it last. */
  async register(token: string, userId: string) {
    await this.prisma.mobileDevice.upsert({
      where: { token },
      create: { token, userId },
      update: { userId },
    });
  }

  async remove(token: string, userId: string) {
    await this.prisma.mobileDevice.deleteMany({ where: { token, userId } });
  }
}
