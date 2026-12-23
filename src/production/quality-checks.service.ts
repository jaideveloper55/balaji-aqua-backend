import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, ProductionStatus, QualityResult } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { dateToDay, todayIST } from '../delivery-orders/delivery-time';
import { QueryQualityChecksDto } from './dto/query-production.dto';
import {
  CreateQualityCheckDto,
  UpdateQualityCheckDto,
} from './dto/quality-check.dto';
import { qualityResult } from './production-math';
import { Readings } from './production.constants';
import { checkInclude, parseDay, toCheckView } from './production.mapper';

type Tx = Prisma.TransactionClient;

// Every write also refreshes the batch's `quality`, in the same transaction.
@Injectable()
export class QualityChecksService {
  constructor(private readonly prisma: PrismaService) {}

  // ─── LIST (newest first) ─────────────────────────────────────────────────
  async findAll(query: QueryQualityChecksDto, companyId: string) {
    const { page = 1, limit = 20 } = query;
    const where: Prisma.QualityCheckWhereInput = {
      companyId,
      result: query.result,
      ...(query.batchNo ? { batch: { batchNo: query.batchNo } } : {}),
    };

    const [total, rows] = await Promise.all([
      this.prisma.qualityCheck.count({ where }),
      this.prisma.qualityCheck.findMany({
        where,
        include: checkInclude,
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      data: rows.map(toCheckView),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  // ─── ADD ─────────────────────────────────────────────────────────────────
  async create(dto: CreateQualityCheckDto, companyId: string, userId: string) {
    const date = this.parseTestDay(dto.date);
    const readings = this.pickReadings(dto);

    return this.prisma.$transaction(async (tx) => {
      const batchId = await this.lockCompletedBatch(tx, dto.batchNo, companyId);
      const check = await tx.qualityCheck.create({
        data: {
          ...readings,
          result: qualityResult(readings),
          date,
          inspector: dto.inspector,
          remarks: dto.remarks || null,
          batchId,
          companyId,
          createdById: userId,
        },
        include: checkInclude,
      });
      await this.syncBatchQuality(tx, batchId);
      return toCheckView(check);
    });
  }

  // ─── EDIT ────────────────────────────────────────────────────────────────
  async update(id: string, dto: UpdateQualityCheckDto, companyId: string) {
    return this.prisma.$transaction(async (tx) => {
      const current = await this.lockCheck(tx, id, companyId);

      // Staying on the same batch is always fine; moving needs a completed one
      const batchId =
        dto.batchNo && dto.batchNo !== current.batch.batchNo
          ? await this.lockCompletedBatch(tx, dto.batchNo, companyId)
          : current.batchId;

      const readings = this.pickReadings(dto, current);
      const updated = await tx.qualityCheck.update({
        where: { id },
        data: {
          ...readings,
          result: qualityResult(readings),
          batchId,
          date:
            dto.date && dto.date !== dateToDay(current.date)
              ? this.parseTestDay(dto.date)
              : undefined,
          inspector: dto.inspector ?? undefined,
          remarks: dto.remarks === undefined ? undefined : dto.remarks || null,
        },
        include: checkInclude,
      });

      await this.syncBatchQuality(tx, batchId);
      if (batchId !== current.batchId) {
        await this.syncBatchQuality(tx, current.batchId); // the one it left
      }
      return toCheckView(updated);
    });
  }

  // ─── DELETE ──────────────────────────────────────────────────────────────
  async remove(id: string, companyId: string) {
    return this.prisma.$transaction(async (tx) => {
      const check = await this.lockCheck(tx, id, companyId);
      await tx.qualityCheck.delete({ where: { id } });
      const quality = await this.syncBatchQuality(tx, check.batchId);
      return {
        message: 'Quality check deleted successfully',
        batchNo: check.batch.batchNo,
        batchQuality: quality.toLowerCase(),
      };
    });
  }

  // ─── HELPERS ─────────────────────────────────────────────────────────────

  /** Batch quality = its latest check (by test day, then entry time); none = pending. */
  private async syncBatchQuality(tx: Tx, batchId: string) {
    const latest = await tx.qualityCheck.findFirst({
      where: { batchId },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      select: { result: true },
    });
    const quality = latest?.result ?? QualityResult.PENDING;
    await tx.productionBatch.update({
      where: { id: batchId },
      data: { quality },
    });
    return quality;
  }

  /** Locks the batch, so checks saved at the same moment can't leave a stale quality. */
  private async lockCompletedBatch(
    tx: Tx,
    batchNo: string,
    companyId: string,
  ): Promise<string> {
    const [batch] = await tx.$queryRaw<
      { id: string; status: ProductionStatus }[]
    >`
      SELECT id, status::text AS status FROM production_batches
      WHERE "batchNo" = ${batchNo} AND "companyId" = ${companyId} FOR UPDATE`;
    if (!batch) throw new NotFoundException(`Batch ${batchNo} not found`);
    if (batch.status !== ProductionStatus.COMPLETED) {
      throw new ConflictException(
        `${batchNo} isn't completed yet. Mark it as completed before its quality check.`,
      );
    }
    return batch.id;
  }

  /** Locks the check's batch first, then reads the check fresh. */
  private async lockCheck(tx: Tx, id: string, companyId: string) {
    await tx.$queryRaw`
      SELECT id FROM production_batches
      WHERE id = (SELECT "batchId" FROM production_quality_checks WHERE id = ${id} AND "companyId" = ${companyId})
      FOR UPDATE`;
    const check = await tx.qualityCheck.findFirst({
      where: { id, companyId },
      include: checkInclude,
    });
    if (!check) throw new NotFoundException('Quality check not found');
    return check;
  }

  /** Readings from the request; on an edit, missing ones come from the saved check. */
  private pickReadings(dto: Partial<Readings>, saved?: Readings): Readings {
    const pick = (k: keyof Readings) => (dto[k] ?? saved?.[k]) as number;
    return {
      tds: pick('tds'),
      ph: pick('ph'),
      temperature: pick('temperature'),
      hardness: pick('hardness'),
      chlorine: pick('chlorine'),
    };
  }

  private parseTestDay(day: string): Date {
    const date = parseDay(day);
    if (day > todayIST()) {
      throw new BadRequestException("Test date can't be in the future");
    }
    return date;
  }
}
