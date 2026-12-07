import { timingSafeEqual } from "node:crypto";

export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  return timingSafeEqual(viewA, viewB) && a.length === b.length;
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization") ?? request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

export async function verifyBearer(
  request: Request,
  expectedToken: string | undefined
): Promise<boolean> {
  if (!expectedToken || expectedToken.trim().length < 16) {
    return false;
  }
  const actual = extractBearerToken(request);
  if (!actual) return false;
  return timingSafeEqualStrings(actual, expectedToken.trim());
}
