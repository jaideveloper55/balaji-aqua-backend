import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { ROLES_KEY } from '../common/guards/roles.guard';
import { InventoryController } from './Inventory.controller';

describe('Stock change access', () => {
  it.each(['stockIn', 'stockOut', 'adjust'] as const)(
    'allows only admin and staff to use %s',
    (route) => {
      expect(
        new Reflector().get<Role[]>(
          ROLES_KEY,
          InventoryController.prototype[route],
        ),
      ).toEqual([Role.ADMIN, Role.STAFF]);
    },
  );
});
