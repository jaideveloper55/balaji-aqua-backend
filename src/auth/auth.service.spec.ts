import { UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { AuthService } from './auth.service';

const account = (id: string, email: string) => ({
  id,
  email,
  password: bcrypt.hashSync('Secret123', 4),
  firstName: 'Ravi',
  lastName: 'Kumar',
  role: 'DELIVERY_BOY',
  isActive: true,
  userCompanies: [
    {
      company: { id: 'c1', name: 'Plant', type: 'WATER_PLANT', isActive: true },
    },
  ],
});

function setup(exact: unknown, similar: unknown[] = []) {
  const prisma = {
    user: {
      findUnique: jest.fn().mockResolvedValue(exact),
      findMany: jest.fn().mockResolvedValue(similar),
      update: jest.fn().mockResolvedValue({}),
    },
    roleMenuPermission: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const jwt = { signAsync: jest.fn().mockResolvedValue('token') };
  const config = { get: jest.fn().mockReturnValue('x') };
  const service = new AuthService(prisma as any, jwt as any, config as any);
  return { service, prisma };
}

describe('AuthService.login email matching', () => {
  const dto = { email: 'ravi_k@gmail.com', password: 'Secret123' };

  it('uses the exact email when there is one', async () => {
    const { service, prisma } = setup(account('u1', 'ravi_k@gmail.com'));
    expect((await service.login(dto)).user.id).toBe('u1');
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });

  it('finds an account saved with capital letters', async () => {
    const { service } = setup(null, [account('u2', 'Ravi_K@Gmail.com')]);
    expect((await service.login(dto)).user.id).toBe('u2');
  });

  it('ignores an account that only matched "_" as a wildcard', async () => {
    const { service } = setup(null, [account('u3', 'RaviXK@gmail.com')]);
    await expect(service.login(dto)).rejects.toThrow(UnauthorizedException);
  });

  it('refuses to guess between two accounts', async () => {
    const { service } = setup(null, [
      account('u4', 'Ravi_K@gmail.com'),
      account('u5', 'RAVI_K@gmail.com'),
    ]);
    await expect(service.login(dto)).rejects.toThrow(UnauthorizedException);
  });
});
