import { applyDecorators, Controller, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from 'src/common/decorators/roles.decorator';
import { CompanyScopeGuard } from 'src/common/guards/company-scope.guard';
import { JwtAuthGuard } from 'src/common/guards/jwt-auth.guard';
import { RolesGuard } from 'src/common/guards/roles.guard';

/**
 * Every HR controller uses this, so access is set in one place.
 * Pay, bank and ID numbers live here: Super Admin only, like the pages.
 */
export const HrController = (path: string, tag: string) =>
  applyDecorators(
    Controller(path),
    ApiTags(tag),
    ApiBearerAuth('JWT-auth'),
    ApiHeader({
      name: 'X-Company-Id',
      description: 'Active company UUID',
      required: true,
    }),
    UseGuards(JwtAuthGuard, RolesGuard, CompanyScopeGuard),
    Roles(Role.SUPER_ADMIN),
  );
