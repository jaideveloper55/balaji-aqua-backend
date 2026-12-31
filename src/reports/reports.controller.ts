import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentCompany } from '../common/guards/current-company.decorator';
import { BusinessReportQueryDto } from './dto/business-report.dto';
import { ReportsService } from './reports.service';

@ApiTags('Reports')
@ApiBearerAuth()
@Controller('reports')
@Roles(Role.SUPER_ADMIN) // shows profit, so owner only
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('business')
  @ApiOperation({
    summary: 'Sales, profit, products, customers, delivery and GST',
    description:
      'One report for dateFrom to dateTo (India business days), compared with ' +
      'the same number of days just before it. At most 400 days.',
  })
  getBusinessReport(
    @CurrentCompany() companyId: string,
    @Query() query: BusinessReportQueryDto,
  ) {
    return this.reports.getBusinessReport(companyId, query);
  }
}
