import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signature header format: `t=<unix seconds>,v1=<hex hmac-sha256>`, where the HMAC covers
 * `${t}.${rawBody}`. Signing the timestamp lets the receiver reject replays of old requests;
 * the event id idempotency check covers replays inside the tolerance window.
 */
export const SIGNATURE_HEADER = 'x-publish-signature';

export function computeSignature(secret: string, timestamp: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

/** Build a header value. Used by the demo CMS and by tests. */
export function signPayload(secret: string, rawBody: string, timestamp: number): string {
  return `t=${timestamp},v1=${computeSignature(secret, timestamp, rawBody)}`;
}

export type VerifyResult =
  | { ok: true; timestamp: number }
  | { ok: false; reason: 'missing' | 'malformed' | 'expired' | 'mismatch' };

export interface VerifyOptions {
  /** Several secrets let you rotate: sign with the new one while the old one still verifies. */
  secrets: readonly string[];
  header: string | undefined;
  rawBody: string;
  /** Current time in ms. */
  now: number;
  /** Allowed clock skew either way, in seconds. Default 300. */
  toleranceSec?: number;
}

export function verifySignature(options: VerifyOptions): VerifyResult {
  const { header } = options;
  if (header === undefined || header === '') return { ok: false, reason: 'missing' };

  let timestamp: number | undefined;
  const candidates: string[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 0) return { ok: false, reason: 'malformed' };
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name === 't') {
      if (!/^\d{1,12}$/.test(value)) return { ok: false, reason: 'malformed' };
      timestamp = Number(value);
    } else if (name === 'v1') {
      if (!/^[0-9a-f]{64}$/.test(value)) return { ok: false, reason: 'malformed' };
      candidates.push(value);
    }
  }
  if (timestamp === undefined || candidates.length === 0) return { ok: false, reason: 'malformed' };

  const tolerance = options.toleranceSec ?? 300;
  if (Math.abs(options.now / 1000 - timestamp) > tolerance) return { ok: false, reason: 'expired' };

  for (const secret of options.secrets) {
    const expected = Buffer.from(computeSignature(secret, timestamp, options.rawBody), 'hex');
    for (const candidate of candidates) {
      // Lengths are equal (both 32 bytes) because the format was validated above.
      if (timingSafeEqual(expected, Buffer.from(candidate, 'hex'))) return { ok: true, timestamp };
    }
  }
  return { ok: false, reason: 'mismatch' };
}
