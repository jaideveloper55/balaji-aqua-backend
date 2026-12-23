import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, ProductionBatch, ProductionStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { todayIST } from '../delivery-orders/delivery-time';
import {
  BatchCostsDto,
  CompleteBatchDto,
  CreateBatchDto,
  HaltBatchDto,
  UpdateBatchDto,
} from './dto/batch.dto';
import { BatchFilterDto, QueryBatchesDto } from './dto/query-production.dto';
import { toCsv } from './production-csv';
import {
  costPerUnit,
  fitCostsToTotal,
  round2,
  sumCosts,
  toCostSplit,
} from './production-math';
import { CostSplit, MAX_EXPORT_ROWS, PRODUCTS } from './production.constants';
import {
  batchInclude,
  costsFromRow,
  costsToColumns,
  dayRange,
  parseDay,
  toBatchView,
} from './production.mapper';

type Tx = Prisma.TransactionClient;

const isUniqueViolation = (e: unknown) =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

@Injectable()
export class ProductionBatchesService {
  constructor(private readonly prisma: PrismaService) {}

  // ─── LIST ────────────────────────────────────────────────────────────────
  async findAll(query: QueryBatchesDto, companyId: string) {
    const { page = 1, limit = 20, sortBy = 'date', sortOrder = 'desc' } = query;
    const where = this.buildWhere(query, companyId);

    const [total, rows] = await Promise.all([
      this.prisma.productionBatch.count({ where }),
      this.prisma.productionBatch.findMany({
        where,
        include: batchInclude,
        // id last, so rows with equal values never jump between pages
        orderBy: [
          { [sortBy]: sortOrder },
          { createdAt: 'desc' },
          { id: 'asc' },
        ],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      data: rows.map(toBatchView),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  // ─── GET ONE ─────────────────────────────────────────────────────────────
  async findOne(id: string, companyId: string) {
    const batch = await this.prisma.productionBatch.findFirst({
      where: { id, companyId },
      include: batchInclude,
    });
    if (!batch) throw new NotFoundException('Batch not found');
    return toBatchView(batch);
  }

  // ─── NEXT NUMBER ─────────────────────────────────────────────────────────
  /** "BATCH-2026-0143". Restarts at 0001 each year; custom numbers are ignored. */
  async nextBatchNo(companyId: string): Promise<string> {
    const prefix = `BATCH-${todayIST().slice(0, 4)}-`;
    const [row] = await this.prisma.$queryRaw<{ max: number | null }[]>`
      SELECT MAX(SUBSTRING("batchNo" FROM '[0-9]+$')::int) AS max
      FROM production_batches
      WHERE "companyId" = ${companyId}
        AND "batchNo" ~ ${`^${prefix}[0-9]{1,8}$`}`;
    return `${prefix}${String((row?.max ?? 0) + 1).padStart(4, '0')}`;
  }

  // ─── START A BATCH ───────────────────────────────────────────────────────
  async create(dto: CreateBatchDto, companyId: string, userId: string) {
    const costs = this.resolveCosts(dto);
    const totalCost = sumCosts(costs);
    const data = {
      date: parseDay(dto.date),
      shift: dto.shift,
      product: dto.product,
      operator: dto.operator,
      targetUnits: dto.targetUnits,
      producedUnits: dto.producedUnits ?? 0,
      wastageUnits: dto.wastageUnits ?? 0,
      inputLitres: dto.inputLitres,
      outputLitres: dto.outputLitres ?? 0,
      ...costsToColumns(costs),
      totalCost,
      costPerUnit: costPerUnit(
        totalCost,
        dto.producedUnits ?? 0,
        dto.targetUnits,
      ),
      remarks: dto.remarks || null,
      companyId,
      createdById: userId,
    };
    this.assertWater({ ...data, status: ProductionStatus.IN_PROGRESS });

    // Two people can get the same automatic number; the unique index catches it, so retry
    for (let attempt = 1; ; attempt++) {
      const batchNo = dto.batchNo ?? (await this.nextBatchNo(companyId));
      try {
        const batch = await this.prisma.productionBatch.create({
          data: { ...data, batchNo },
          include: batchInclude,
        });
        return toBatchView(batch);
      } catch (e) {
        if (!isUniqueViolation(e)) throw e;
        if (dto.batchNo || attempt >= 5) throw this.numberTaken(batchNo);
      }
    }
  }

  // ─── EDIT (any status) ───────────────────────────────────────────────────
  // Rule: a field you leave out stays as it is.
  async update(id: string, dto: UpdateBatchDto, companyId: string) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const current = await this.lockBatch(tx, id, companyId);

        const next = {
          product: dto.product ?? current.product,
          targetUnits: dto.targetUnits ?? current.targetUnits,
          producedUnits: dto.producedUnits ?? current.producedUnits,
          inputLitres: dto.inputLitres ?? Number(current.inputLitres),
          outputLitres: dto.outputLitres ?? Number(current.outputLitres),
        };
        this.assertWater({ ...next, status: current.status });

        const costs = this.resolveCosts(dto, costsFromRow(current));
        const totalCost = sumCosts(costs);

        const updated = await tx.productionBatch.update({
          where: { id },
          data: {
            ...next,
            batchNo: dto.batchNo ?? undefined,
            date: dto.date ? parseDay(dto.date) : undefined,
            shift: dto.shift ?? undefined,
            operator: dto.operator ?? undefined,
            wastageUnits: dto.wastageUnits ?? undefined,
            ...costsToColumns(costs),
            totalCost,
            costPerUnit: costPerUnit(
              totalCost,
              next.producedUnits,
              next.targetUnits,
            ),
            remarks:
              dto.remarks === undefined ? undefined : dto.remarks || null,
          },
          include: batchInclude,
        });
        return toBatchView(updated);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw this.numberTaken(dto.batchNo);
      throw e;
    }
  }

  // ─── STATUS: running -> completed | halted, halted -> running ────────────

  /** Ends the run. Results that weren't sent or recorded are filled from the target. */
  async complete(id: string, dto: CompleteBatchDto, companyId: string) {
    return this.changeStatus(
      id,
      companyId,
      ProductionStatus.IN_PROGRESS,
      (b) => {
        const producedUnits =
          dto.producedUnits ?? (b.producedUnits || b.targetUnits);
        const inputLitres = Number(b.inputLitres);
        const filled = round2(
          producedUnits * (PRODUCTS[b.product]?.litres ?? 0),
        );
        const outputLitres =
          dto.outputLitres ??
          (Number(b.outputLitres) || Math.min(filled, inputLitres));

        const next = { ...b, producedUnits, inputLitres, outputLitres };
        this.assertWater({ ...next, status: ProductionStatus.COMPLETED });

        return {
          status: ProductionStatus.COMPLETED,
          endedAt: new Date(),
          producedUnits,
          outputLitres,
          wastageUnits: dto.wastageUnits ?? undefined,
          costPerUnit: costPerUnit(
            Number(b.totalCost),
            producedUnits,
            b.targetUnits,
          ),
        };
      },
    );
  }

  async halt(id: string, dto: HaltBatchDto, companyId: string) {
    return this.changeStatus(
      id,
      companyId,
      ProductionStatus.IN_PROGRESS,
      () => ({
        status: ProductionStatus.HALTED,
        endedAt: new Date(),
        haltReason: dto.reason,
      }),
    );
  }

  async resume(id: string, companyId: string) {
    return this.changeStatus(id, companyId, ProductionStatus.HALTED, () => ({
      status: ProductionStatus.IN_PROGRESS,
      endedAt: null,
    }));
  }

  // ─── DELETE (its quality checks go with it) ──────────────────────────────
  async remove(id: string, companyId: string) {
    const { count } = await this.prisma.productionBatch.deleteMany({
      where: { id, companyId },
    });
    if (count === 0) throw new NotFoundException('Batch not found');
    return { message: 'Batch deleted successfully' };
  }

  // ─── EXPORT ──────────────────────────────────────────────────────────────
  /** Every batch matching the filters (no paging), as CSV. */
  async exportCsv(filters: BatchFilterDto, companyId: string) {
    const rows = await this.prisma.productionBatch.findMany({
      where: this.buildWhere(filters, companyId),
      include: batchInclude,
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      take: MAX_EXPORT_ROWS + 1, // one extra tells us there are too many
    });
    if (rows.length > MAX_EXPORT_ROWS) {
      throw new BadRequestException(
        `Too many batches to export (over ${MAX_EXPORT_ROWS}). Please narrow the date range.`,
      );
    }

    const headers = [
      'Batch No',
      'Date',
      'Shift',
      'Product',
      'Operator',
      'Status',
      'Quality',
      'Target Units',
      'Produced Units',
      'Wastage Units',
      'Input Litres',
      'Output Litres',
      'Total Cost',
      'Cost Per Unit',
      'Start Time',
      'End Time',
      'Halt Reason',
      'Remarks',
    ];
    const lines = rows
      .map(toBatchView)
      .map((b) => [
        b.batchNo,
        b.date,
        b.shift,
        b.product,
        b.operator,
        b.status,
        b.quality,
        b.targetUnits,
        b.producedUnits,
        b.wastageUnits,
        b.inputLitres,
        b.outputLitres,
        b.totalCost,
        b.costPerUnit,
        b.startTime,
        b.endTime,
        b.haltReason,
        b.remarks,
      ]);
    return {
      filename: `production_${todayIST()}.csv`,
      buffer: toCsv(headers, lines),
    };
  }

  // ─── HELPERS ─────────────────────────────────────────────────────────────

  private buildWhere(
    q: BatchFilterDto,
    companyId: string,
  ): Prisma.ProductionBatchWhereInput {
    const contains = { contains: q.search, mode: 'insensitive' as const };
    return {
      companyId,
      status: q.status,
      shift: q.shift,
      quality: q.quality,
      date: dayRange(q.dateFrom, q.dateTo),
      ...(q.search
        ? {
            OR: [
              { batchNo: contains },
              { product: contains },
              { operator: contains },
            ],
          }
        : {}),
    };
  }

  /** Locks the row until the transaction ends, so two edits can't overwrite each other. */
  private async lockBatch(tx: Tx, id: string, companyId: string) {
    await tx.$queryRaw`SELECT id FROM production_batches WHERE id = ${id} AND "companyId" = ${companyId} FOR UPDATE`;
    const batch = await tx.productionBatch.findFirst({
      where: { id, companyId },
    });
    if (!batch) throw new NotFoundException('Batch not found');
    return batch;
  }

  /** Moves a batch on only if it is in the `from` status; a double click gets a 409. */
  private changeStatus(
    id: string,
    companyId: string,
    from: ProductionStatus,
    changes: (batch: ProductionBatch) => Prisma.ProductionBatchUpdateInput,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const batch = await this.lockBatch(tx, id, companyId);
      if (batch.status !== from) {
        const label = (s: ProductionStatus) =>
          s.toLowerCase().replace('_', ' ');
        throw new ConflictException(
          `${batch.batchNo} is ${label(batch.status)}. This needs a batch that is ${label(from)}.`,
        );
      }
      const updated = await tx.productionBatch.update({
        where: { id },
        data: changes(batch),
        include: batchInclude,
      });
      return toBatchView(updated);
    });
  }

  /** New split: the one sent, or the current one fitted to a new total. */
  private resolveCosts(
    dto: { costs?: BatchCostsDto; totalCost?: number },
    current: CostSplit = toCostSplit(),
  ): CostSplit {
    if (!dto.costs) {
      return dto.totalCost == null
        ? current
        : fitCostsToTotal(current, dto.totalCost);
    }
    const split = toCostSplit(dto.costs);
    if (dto.totalCost != null && dto.totalCost !== sumCosts(split)) {
      throw new BadRequestException(
        `totalCost (${dto.totalCost}) doesn't match the cost split (${sumCosts(split)})`,
      );
    }
    return split;
  }

  /** Can't fill more than went in; a running batch must have enough for its target. */
  private assertWater(b: {
    status: ProductionStatus;
    product: string;
    targetUnits: number;
    inputLitres: number;
    outputLitres: number;
  }) {
    const needed = round2(b.targetUnits * (PRODUCTS[b.product]?.litres ?? 0));
    if (b.status === ProductionStatus.IN_PROGRESS && b.inputLitres < needed) {
      throw new BadRequestException(
        `Not enough water: ${needed} L needed for ${b.targetUnits} × ${b.product}`,
      );
    }
    if (b.outputLitres > b.inputLitres) {
      throw new BadRequestException(
        `Water filled (${b.outputLitres} L) can't be more than the ${b.inputLitres} L going in`,
      );
    }
  }

  private numberTaken(batchNo?: string) {
    return new ConflictException(`Batch number ${batchNo} is already used`);
  }
}
