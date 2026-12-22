import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { Role } from '../types/domain';

export interface JwtPayload {
  sub: string;
  role: Role;
  email: string;
  actorId?: string; // riderId or restaurantId when applicable
}

export function signJwt(payload: JwtPayload): string {
  return jwt.sign(payload, env.jwtSecret, {
    expiresIn: env.jwtExpiresIn as jwt.SignOptions['expiresIn'],
  });
}

export function verifyJwt(token: string): JwtPayload {
  return jwt.verify(token, env.jwtSecret) as JwtPayload;
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function signWebhookPayload(
  secret: string,
  timestampUnixSeconds: number,
  rawBody: string
): string {
  const signedContent = `${timestampUnixSeconds}.${rawBody}`;
  const sig = crypto.createHmac('sha256', secret).update(signedContent).digest('hex');
  return `t=${timestampUnixSeconds},v1=${sig}`;
}

export function parseAndVerifyWebhookSignature(
  headerValue: string | undefined,
  rawBody: string,
  secret: string,
  toleranceSeconds: number,
  nowUnixSeconds = Math.floor(Date.now() / 1000)
): { valid: boolean; reason?: string; timestamp?: number } {
  if (!headerValue) {
    return { valid: false, reason: 'Missing X-Signature header' };
  }

  const parts = headerValue.split(',').map((p) => p.trim());
  let tStr: string | undefined;
  let v1Str: string | undefined;

  for (const part of parts) {
    if (part.startsWith('t=')) tStr = part.slice(2);
    if (part.startsWith('v1=')) v1Str = part.slice(3);
  }

  if (!tStr || !v1Str || !/^\d+$/.test(tStr) || !/^[0-9a-fA-F]{64}$/.test(v1Str)) {
    return { valid: false, reason: 'Malformed X-Signature header' };
  }

  const timestamp = Number(tStr);
  if (Math.abs(nowUnixSeconds - timestamp) > toleranceSeconds) {
    return { valid: false, reason: 'Webhook timestamp outside allowed tolerance window' };
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${tStr}.${rawBody}`)
    .digest('hex');

  const actualBuf = Buffer.from(v1Str.toLowerCase(), 'utf8');
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), 'utf8');

  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return { valid: false, reason: 'Webhook HMAC signature mismatch' };
  }

  return { valid: true, timestamp };
}
