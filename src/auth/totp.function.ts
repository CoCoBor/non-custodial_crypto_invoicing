import { randomBytes, createHmac } from "node:crypto";

const ALGORITHM = "SHA1"
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const DIGITS = 6;
const PERIOD_SECONDS = 30;
const WINDOW = 1;

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";

  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  while (output.length % 8 !== 0) {
    output += "=";
  }

  return output;
}

function base32Decode(input: string): Buffer | undefined {
  const cleaned = input.toUpperCase().replace(/=+$/, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const char of cleaned) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) {
      return undefined;
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

function counterToBuffer(counter: number): Buffer {
  const buffer = Buffer.alloc(8);
  let remaining = BigInt(Math.floor(counter));
  for (let i = 7; i >= 0; i--) {
    buffer[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return buffer;
}

function hotp(keyBuffer: Buffer, counter: number): string {
  const counterBuffer = counterToBuffer(counter);
  const hmac = createHmac(ALGORITHM, keyBuffer).update(counterBuffer).digest();

  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    (((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)) %
    10 ** DIGITS;

  return String(code).padStart(DIGITS, "0");
}

function currentStep(atTime: Date): number {
  return Math.floor(atTime.getTime() / 1000 / PERIOD_SECONDS);
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function generateTotpCode(
  secret: string,
  atTime: Date = new Date(),
): string {
  const keyBuffer = base32Decode(secret);
  if (!keyBuffer) {
    throw new Error("invalid base32 secret");
  }
  return hotp(keyBuffer, currentStep(atTime));
}

export function verifyTotpCode(
  secret: string,
  code: string,
  atTime: Date = new Date(),
): number | undefined {
  const keyBuffer = base32Decode(secret);
  const normaliseCode = code.replace(/\s/g, "")
  if (!keyBuffer) return undefined

  const step = currentStep(atTime);

  for (let window = -WINDOW; window <= WINDOW; window++) {
    const candidateStep = step + window;
    if (hotp(keyBuffer, candidateStep) === normaliseCode) {
      return candidateStep;
    }
  }

  return undefined;
}

export function buildTotpUri(
  issuer: string,
  accountPublicId: string,
  secret: string,
): string {
  const label = encodeURIComponent(`${issuer}:${accountPublicId}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: ALGORITHM,
    digits: String(DIGITS),
    period: String(PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}