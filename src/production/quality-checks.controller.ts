import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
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
import { QueryQualityChecksDto } from './dto/query-production.dto';
import {
  CreateQualityCheckDto,
  UpdateQualityCheckDto,
} from './dto/quality-check.dto';
import { QualityChecksService } from './quality-checks.service';

@ApiTags('Production')
@ApiBearerAuth('JWT-auth')
@ApiHeader({
  name: 'X-Company-Id',
  description: 'Active company UUID',
  required: true,
})
@UseGuards(JwtAuthGuard, RolesGuard, CompanyScopeGuard)
@Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
@Controller('production/quality-checks')
export class QualityChecksController {
  constructor(private readonly service: QualityChecksService) {}

  @Get()
  @ApiOperation({ summary: 'List quality checks, newest first' })
  findAll(
    @Query() q: QueryQualityChecksDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.service.findAll(q, companyId);
  }

  @Post()
  @ApiOperation({ summary: 'Add a check; pass/fail comes from the readings' })
  @ApiResponse({ status: 404, description: 'No batch with this number' })
  @ApiResponse({ status: 409, description: 'Batch is not completed yet' })
  create(
    @Body() dto: CreateQualityCheckDto,
    @CurrentCompany() companyId: string,
    @CurrentUser('sub') userId: string,
  ) {
    return this.service.create(dto, companyId, userId);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Correct a check; the result is worked out again' })
  update(
    @Param('id') id: string,
    @Body() dto: UpdateQualityCheckDto,
    @CurrentCompany() companyId: string,
  ) {
    return this.service.update(id, dto, companyId);
  }

  @Delete(':id')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiOperation({
    summary: 'Delete a check; the batch falls back to its previous result',
  })
  remove(@Param('id') id: string, @CurrentCompany() companyId: string) {
    return this.service.remove(id, companyId);
  }
}
