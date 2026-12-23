import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { Role } from '@prisma/client';

import { PettyCashService } from './petty-cash.service';
import { AddCashDto } from './dto/add-cash.dto';
import { SpendCashDto } from './dto/spend-cash.dto';
import { QueryPettyCashDto } from './dto/query-petty-cash.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentCompany } from '../common/guards/current-company.decorator';
import { Roles } from '../common/decorators/roles.decorator';

@ApiTags('Petty Cash')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('petty-cash')
export class PettyCashController {
  constructor(private readonly pettyCashService: PettyCashService) {}

  @Get('balance')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'Get current petty cash balance + today activity' })
  @ApiResponse({ status: 200, description: 'Balance returned' })
  getBalance(@CurrentCompany() companyId: string) {
    return this.pettyCashService.getBalance(companyId);
  }

  @Get('transactions')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiOperation({ summary: 'Get petty cash transaction log' })
  @ApiResponse({ status: 200, description: 'Transactions returned' })
  getTransactions(
    @CurrentCompany() companyId: string,
    @Query() query: QueryPettyCashDto,
  ) {
    return this.pettyCashService.getTransactions(companyId, query);
  }

  @Post('add')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Add cash to petty cash box (IN)' })
  @ApiResponse({ status: 201, description: 'Cash added, balance updated' })
  addCash(@CurrentCompany() companyId: string, @Body() dto: AddCashDto) {
    return this.pettyCashService.addCash(companyId, dto);
  }

  @Post('spend')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Spend cash from petty cash box (OUT)' })
  @ApiResponse({
    status: 201,
    description: 'Expense recorded, balance updated',
  })
  @ApiResponse({ status: 400, description: 'Insufficient cash balance' })
  spendCash(@CurrentCompany() companyId: string, @Body() dto: SpendCashDto) {
    return this.pettyCashService.spendCash(companyId, dto);
  }

  @Patch('reconcile')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reconcile all petty cash transactions up to now' })
  @ApiResponse({ status: 200, description: '{ message, reconciledTill }' })
  reconcile(@CurrentCompany() companyId: string) {
    return this.pettyCashService.reconcile(companyId);
  }
}
