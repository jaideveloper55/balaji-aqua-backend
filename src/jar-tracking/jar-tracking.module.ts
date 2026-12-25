import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { JarEntriesService } from './jar-entries.service';
import { JarOverviewService } from './jar-overview.service';
import { JarTrackingController } from './jar-tracking.controller';

// Returnable jars: who holds them, what's in the plant, and every move between the two.
@Module({
  imports: [PrismaModule],
  controllers: [JarTrackingController],
  providers: [JarEntriesService, JarOverviewService],
})
export class JarTrackingModule {}
