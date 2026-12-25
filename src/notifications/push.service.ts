import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { readFileSync } from 'fs';
import { PrismaService } from '../prisma/prisma.service';

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TIMEOUT_MS = 10_000;

// The private key file from Firebase: Project settings > Service accounts
interface FirebaseKey {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri: string;
}

// Alerts on the phones of people signed in to the delivery app, sent through Firebase.
// Set FIREBASE_KEY_FILE to the path of the key file; without it nothing is sent.
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private readonly key: FirebaseKey | null;
  private access: { token: string; expiresAt: number } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    this.key = this.readKey(config.get<string>('FIREBASE_KEY_FILE'));
  }

  /** Never throws: a failed alert must not fail the work it is about. */
  async sendToUser(
    userId: string,
    alert: { title: string; body: string },
  ): Promise<void> {
    if (!this.key) return;
    try {
      const devices = await this.prisma.mobileDevice.findMany({
        where: { userId, user: { isActive: true } },
        select: { token: true },
      });
      if (devices.length === 0) return;
      const access = await this.accessToken(this.key);
      await Promise.all(
        devices.map((d) => this.send(this.key!, access, d.token, alert)),
      );
    } catch (e) {
      this.logger.error(`Could not send the alert: ${String(e)}`);
    }
  }

  private async send(
    key: FirebaseKey,
    access: string,
    token: string,
    alert: { title: string; body: string },
  ) {
    const res = await fetch(
      `https://fcm.googleapis.com/v1/projects/${key.project_id}/messages:send`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${access}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token,
            notification: alert,
            // HIGH wakes a sleeping phone; the app creates the "orders" channel
            android: {
              priority: 'HIGH',
              notification: { channel_id: 'orders', sound: 'default' },
            },
          },
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    if (res.ok) return;

    const error = await res.text();
    if (error.includes('UNREGISTERED')) {
      // The app was removed from that phone
      await this.prisma.mobileDevice.deleteMany({ where: { token } });
      return;
    }
    this.logger.error(`Firebase refused an alert (${res.status}): ${error}`);
  }

  /** Google's access token, good for an hour. */
  private async accessToken(key: FirebaseKey): Promise<string> {
    if (this.access && this.access.expiresAt > Date.now()) {
      return this.access.token;
    }
    const assertion = new JwtService().sign(
      { scope: SCOPE },
      {
        algorithm: 'RS256',
        privateKey: key.private_key,
        issuer: key.client_email,
        audience: key.token_uri,
        expiresIn: 3600,
      },
    );
    const res = await fetch(key.token_uri, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Google sign-in failed (${res.status})`);
    const data = (await res.json()) as {
      access_token: string;
      expires_in: number;
    };
    this.access = {
      token: data.access_token,
      expiresAt: Date.now() + (data.expires_in - 60) * 1000,
    };
    return data.access_token;
  }

  private readKey(path?: string): FirebaseKey | null {
    if (!path) {
      this.logger.warn('Phone alerts are off: FIREBASE_KEY_FILE is not set');
      return null;
    }
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as FirebaseKey;
    } catch {
      this.logger.error('Phone alerts are off: cannot read FIREBASE_KEY_FILE');
      return null;
    }
  }
}
