/**
 * GitHub webhook signature verification (HMAC-SHA256 over the raw body bytes).
 */
const encoder = new TextEncoder();

/** Constant-time string comparison (for equal-length hex digests). */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    // Still walk a fixed number of steps so the early return does not leak
    // anything beyond the (public, fixed-size) length mismatch.
    let sink = 0;
    for (let i = 0; i < 64; i++) sink |= (a.charCodeAt(i % (a.length || 1)) || 0) ^ 1;
    return sink === 0 && a.length === b.length;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/** Raw HMAC-SHA256 digest as lowercase hex. */
export async function hmacSha256Hex(secret: string, data: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, data);
  return bytesToHex(new Uint8Array(sig));
}

/** `sha256=<hex>` header value for an arbitrary body. */
export async function signSha256(secret: string, data: Uint8Array): Promise<string> {
  return `sha256=${await hmacSha256Hex(secret, data)}`;
}

/**
 * Verify a GitHub `X-Hub-Signature-256` header against the exact raw body bytes.
 * Returns false for missing / malformed headers, wrong secrets or tampered bodies.
 */
export async function verifyGitHubSignature(
  secret: string,
  body: Uint8Array,
  header: string | null | undefined,
): Promise<boolean> {
  if (!secret || !header) return false;
  const prefix = "sha256=";
  if (!header.startsWith(prefix)) return false;
  const provided = header.slice(prefix.length).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(provided)) return false;
  const expected = await hmacSha256Hex(secret, body);
  return timingSafeEqual(expected, provided);
}
