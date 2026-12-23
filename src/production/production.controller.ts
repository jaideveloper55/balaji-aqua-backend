import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiProduces,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from 'src/common/guards/jwt-auth.guard';
import { RolesGuard } from 'src/common/guards/roles.guard';
import { CompanyScopeGuard } from 'src/common/guards/company-scope.guard';
import { CurrentCompany } from 'src/common/guards/current-company.decorator';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { Roles } from 'src/common/decorators/roles.decorator';
import {
  CompleteBatchDto,
  CreateBatchDto,
  HaltBatchDto,
  UpdateBatchDto,
} from './dto/batch.dto';
import {
  BatchFilterDto,
  OverviewQueryDto,
  QueryBatchesDto,
} from './dto/query-production.dto';
import { ProductionBatchesService } from './production-batches.service';
import { ProductionOverviewService } from './production-overview.service';

// Office roles run production; only admins delete. SUPER_ADMIN always passes.
@ApiTags('Production')
@ApiBearerAuth('JWT-auth')
@ApiHeader({
  name: 'X-Company-Id',
  description: 'Active company UUID',
  required: true,
})
@UseGuards(JwtAuthGuard, RolesGuard, CompanyScopeGuard)
@Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
@Controller('production')
export class ProductionController {
  constructor(
    private readonly batches: ProductionBatchesService,
    private readonly overview: ProductionOverviewService,
  ) {}

  @Get('overview')
  @ApiOperation({ summary: 'Stat cards, month cost split and daily trend' })
  getOverview(
    @Query() q: OverviewQueryDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.overview.getOverview(companyId, q.days);
  }

  // NOTE: fixed paths (next-number, export) must stay above 'batches/:id'

  @Get('batches/next-number')
  @ApiOperation({ summary: 'Suggested number for the New Batch form' })
  async nextNumber(@CurrentCompany() companyId: string) {
    return { batchNo: await this.batches.nextBatchNo(companyId) };
  }

  @Get('batches/export')
  @ApiOperation({ summary: 'Download the filtered batches as CSV' })
  @ApiProduces('text/csv')
  async export(
    @Query() filters: BatchFilterDto,
    @CurrentCompany() companyId: string,
    @Res() res: Response,
  ) {
    const file = await this.batches.exportCsv(filters, companyId);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${file.filename}"`,
    );
    res.send(file.buffer);
  }

  @Get('batches')
  @ApiOperation({ summary: 'List batches with filters, sorting and paging' })
  findAll(@Query() q: QueryBatchesDto, @CurrentCompany() companyId: string) {
    return this.batches.findAll(q, companyId);
  }

  @Get('batches/:id')
  @ApiOperation({ summary: 'Get one batch' })
  findOne(@Param('id') id: string, @CurrentCompany() companyId: string) {
    return this.batches.findOne(id, companyId);
  }

  @Post('batches')
  @ApiOperation({ summary: 'Start a batch (status: in_progress)' })
  @ApiResponse({ status: 400, description: 'Not enough water for the target' })
  @ApiResponse({ status: 409, description: 'Batch number already used' })
  create(
    @Body() dto: CreateBatchDto,
    @CurrentCompany() companyId: string,
    @CurrentUser('sub') userId: string,
  ) {
    return this.batches.create(dto, companyId, userId);
  }

  @Patch('batches/:id')
  @ApiOperation({ summary: 'Edit details, results or cost' })
  @ApiResponse({ status: 409, description: 'Batch number already used' })
  update(
    @Param('id') id: string,
    @Body() dto: UpdateBatchDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.batches.update(id, dto, companyId);
  }

  @Post('batches/:id/complete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'End a running batch; it then waits for its check' })
  @ApiResponse({ status: 409, description: 'Batch is not running' })
  complete(
    @Param('id') id: string,
    @Body() dto: CompleteBatchDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.batches.complete(id, dto, companyId);
  }

  @Post('batches/:id/halt')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Stop a running batch, with the reason' })
  @ApiResponse({ status: 409, description: 'Batch is not running' })
  halt(
    @Param('id') id: string,
    @Body() dto: HaltBatchDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.batches.halt(id, dto, companyId);
  }

  @Post('batches/:id/resume')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Put a halted batch back on the line' })
  @ApiResponse({ status: 409, description: 'Batch is not halted' })
  resume(@Param('id') id: string, @CurrentCompany() companyId: string) {
    return this.batches.resume(id, companyId);
  }

  @Delete('batches/:id')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiOperation({ summary: 'Delete a batch and its quality checks' })
  remove(@Param('id') id: string, @CurrentCompany() companyId: string) {
    return this.batches.remove(id, companyId);
  }
}
