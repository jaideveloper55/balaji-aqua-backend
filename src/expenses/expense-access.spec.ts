import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { RolesGuard } from '../common/guards/roles.guard';
import { CategoriesController } from '../expense-categories/categories.controller';
import { PettyCashController } from '../petty-cash/petty-cash.controller';
import { RecurringController } from '../recurring-expenses/recurring.controller';
import { VendorsController } from '../vendors/Vendors.controller';
import { ExpensesController } from './expenses.controller';

type Handler = (...args: unknown[]) => unknown;

// Every route of the Expense Management page, read from the real controllers.
const routes = [
  ExpensesController,
  CategoriesController,
  VendorsController,
  RecurringController,
  PettyCashController,
].flatMap((controller) => {
  const proto = controller.prototype as unknown as Record<string, Handler>;
  return Object.getOwnPropertyNames(proto)
    .filter((name) => Reflect.hasMetadata(METHOD_METADATA, proto[name]))
    .map((name) => ({
      name: `${controller.name}.${name}`,
      controller,
      handler: proto[name],
      isDelete:
        Reflect.getMetadata(METHOD_METADATA, proto[name]) ===
        RequestMethod.DELETE,
    }));
});

const allowed = (route: (typeof routes)[number], role: Role) => {
  const context = {
    getHandler: () => route.handler,
    getClass: () => route.controller,
    switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
  };
  try {
    return new RolesGuard(new Reflector()).canActivate(context as never);
  } catch {
    return false;
  }
};

describe('Expense Management access', () => {
  it.each(routes)('$name: staff can do everything except delete', (route) => {
    expect(allowed(route, Role.STAFF)).toBe(!route.isDelete);
  });

  it.each(routes)('$name: admin yes, delivery boy no', (route) => {
    expect(allowed(route, Role.ADMIN)).toBe(true);
    expect(allowed(route, Role.DELIVERY_BOY)).toBe(false);
  });
});
