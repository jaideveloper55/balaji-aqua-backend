import { MenuKey, PrismaClient, Role } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { UamService } from '../src/uam/uam.service';

// Saves rows, so it only runs against a throwaway database given on purpose:
//   TEST_DATABASE_URL=postgresql://... npx jest --config test/jest-e2e.json uam
const url = process.env.TEST_DATABASE_URL;

(url ? describe : describe.skip)('Role menu access', () => {
  let db: PrismaClient;
  let uam: UamService;

  const isOn = async (role: Role) =>
    (await uam.getRolePermissions(role)).find(
      (item) => item.menuKey === MenuKey.PRODUCTION,
    )?.isEnabled;

  beforeAll(() => {
    db = new PrismaClient({ datasourceUrl: url });
    uam = new UamService(db as unknown as PrismaService);
  });

  beforeEach(() => db.roleMenuPermission.deleteMany());
  afterAll(() => db.$disconnect());

  it('lists Production, switched off until it is turned on', async () => {
    expect(await isOn(Role.STAFF)).toBe(false);
  });

  it('saves Production on and off for one role only', async () => {
    const save = (isEnabled: boolean) =>
      uam.updateRolePermissions(Role.STAFF, {
        items: [{ menuKey: MenuKey.PRODUCTION, isEnabled }],
      });

    await save(true);
    expect(await isOn(Role.STAFF)).toBe(true);
    expect(await isOn(Role.ADMIN)).toBe(false);

    await save(false);
    expect(await isOn(Role.STAFF)).toBe(false);
  });
});
