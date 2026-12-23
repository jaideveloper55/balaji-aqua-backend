import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { ProductionBatchesService } from './production-batches.service';
import { ProductionOverviewService } from './production-overview.service';
import { ProductionController } from './production.controller';
import { QualityChecksController } from './quality-checks.controller';
import { QualityChecksService } from './quality-checks.service';

// Batches on the filling line, their water tests, and the overview numbers.
@Module({
  imports: [PrismaModule],
  controllers: [ProductionController, QualityChecksController],
  providers: [
    ProductionBatchesService,
    QualityChecksService,
    ProductionOverviewService,
  ],
})
export class ProductionModule {}
