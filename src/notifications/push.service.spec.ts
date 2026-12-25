import { generateKeyPairSync } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { JwtService } from '@nestjs/jwt';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma/prisma.service';
import { PushService } from './push.service';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const alert = { title: 'New order: Deva', body: 'Today · 7 × 300 ml' };

describe('PushService', () => {
  const dir = mkdtempSync(join(tmpdir(), 'push-'));
  const keyFile = join(dir, 'key.json');
  writeFileSync(
    keyFile,
    JSON.stringify({
      project_id: 'plant',
      client_email: 'server@plant.test',
      private_key: privateKey,
      token_uri: 'https://google.test/token',
    }),
  );
  afterAll(() => rmSync(dir, { recursive: true }));

  const mobileDevice = { findMany: jest.fn(), deleteMany: jest.fn() };
  const make = (path?: string) =>
    new PushService(
      { mobileDevice } as unknown as PrismaService,
      { get: () => path } as unknown as ConfigService,
    );
  let fetchMock: jest.SpyInstance<Promise<Response>, Parameters<typeof fetch>>;
  // What Firebase answers for each phone
  let answers: Record<string, () => Response>;

  beforeEach(() => {
    jest.clearAllMocks();
    answers = {};
    mobileDevice.findMany.mockResolvedValue([{ token: 'a' }, { token: 'b' }]);
    fetchMock = jest.spyOn(global, 'fetch').mockImplementation((url, init) => {
      if (url === 'https://google.test/token')
        return Promise.resolve(
          Response.json({ access_token: 'access', expires_in: 3600 }),
        );
      const { message } = JSON.parse(init!.body as string) as {
        message: { token: string };
      };
      return Promise.resolve(answers[message.token]?.() ?? Response.json({}));
    });
  });
  afterEach(() => fetchMock.mockRestore());

  it('sends to every phone, signing in to Google once', async () => {
    const push = make(keyFile);
    await push.sendToUser('u', alert);
    await push.sendToUser('u', alert);

    const [login, ...sends] = fetchMock.mock.calls;
    const assertion = (login[1]!.body as URLSearchParams).get('assertion')!;
    expect(
      new JwtService().verify<object>(assertion, {
        publicKey,
        algorithms: ['RS256'],
      }),
    ).toMatchObject({
      iss: 'server@plant.test',
      aud: 'https://google.test/token',
    });
    expect(sends).toHaveLength(4);
    expect(sends[0][0]).toBe(
      'https://fcm.googleapis.com/v1/projects/plant/messages:send',
    );
    expect(JSON.parse(sends[0][1]!.body as string)).toMatchObject({
      message: { token: 'a', notification: alert },
    });
  });

  it('forgets only a phone that removed the app', async () => {
    answers = {
      a: () =>
        Response.json(
          { error: { details: [{ errorCode: 'UNREGISTERED' }] } },
          { status: 404 },
        ),
      b: () => new Response('busy', { status: 503 }),
    };
    await make(keyFile).sendToUser('u', alert);
    expect(mobileDevice.deleteMany.mock.calls).toEqual([
      [{ where: { token: 'a' } }],
    ]);
  });

  it('never throws, and stays quiet when it is not set up', async () => {
    await make().sendToUser('u', alert);
    await make('/no/such/file.json').sendToUser('u', alert);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockRejectedValue(new Error('no internet'));
    await expect(make(keyFile).sendToUser('u', alert)).resolves.toBeUndefined();
  });
});
