import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiOkResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';

import { DashboardService } from './dashboard.service';
import {
  DashboardSummaryDto,
  DashboardSummaryQueryDto,
} from './dto/dashboard-summary.dto';
import { SalesTrendDto, SalesTrendQueryDto } from './dto/sales-trend.dto';
import { CurrentCompany } from 'src/common/guards/current-company.decorator';
import { JwtAuthGuard } from 'src/common/guards/jwt-auth.guard';

@ApiTags('Dashboard')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('dashboard')
export class DashboardController {
  constructor(private readonly dashboardService: DashboardService) {}

  @Get('summary')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get dashboard summary',
    description:
      'Returns KPIs, payment split, outstanding-by-risk, top due customers, ' +
      'and stock levels — all filtered to the logged-in company. Optional ' +
      'dateFrom/dateTo scope the collection/billing figures to a period; ' +
      'omit both for the live "today" view.',
  })
  @ApiOkResponse({ type: DashboardSummaryDto })
  async getSummary(
    @CurrentCompany() companyId: string,
    @Query() query: DashboardSummaryQueryDto,
  ): Promise<DashboardSummaryDto> {
    return this.dashboardService.getSummary(
      companyId,
      query.dateFrom,
      query.dateTo,
    );
  }

  @Get('sales-trend')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get billed vs collected over time',
    description:
      'One point per day, week or month between dateFrom and dateTo ' +
      '(India business days), for the dashboard sales chart. Every bucket ' +
      'in the range is returned; empty ones are 0. Max 400 days.',
  })
  @ApiOkResponse({ type: SalesTrendDto })
  async getSalesTrend(
    @CurrentCompany() companyId: string,
    @Query() query: SalesTrendQueryDto,
  ): Promise<SalesTrendDto> {
    return this.dashboardService.getSalesTrend(companyId, query);
  }
}
