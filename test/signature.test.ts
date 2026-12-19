import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { hmacSha256Hex, signSha256, timingSafeEqual, verifyGitHubSignature } from "../src/signature";

const SECRET = ["test", "webhook", "signing", "key"].join("-");
const BODY = '{"zen":"Keep it logically awesome.","hook_id":1}';
const bytes = new TextEncoder().encode(BODY);

function nodeSignature(secret: string, data: Uint8Array): string {
  return "sha256=" + createHmac("sha256", secret).update(data).digest("hex");
}

describe("verifyGitHubSignature", () => {
  it("accepts a valid sha256 HMAC signature over the raw body", async () => {
    await expect(verifyGitHubSignature(SECRET, bytes, nodeSignature(SECRET, bytes))).resolves.toBe(true);
  });

  it("accepts an uppercase hex digest", async () => {
    const header = nodeSignature(SECRET, bytes).replace("sha256=", "sha256=").toUpperCase().replace("SHA256=", "sha256=");
    await expect(verifyGitHubSignature(SECRET, bytes, header)).resolves.toBe(true);
  });

  it("rejects a signature made with a different secret", async () => {
    await expect(verifyGitHubSignature(SECRET, bytes, nodeSignature("other-secret", bytes))).resolves.toBe(false);
  });

  it("rejects a tampered body (even a single byte difference)", async () => {
    const tampered = new TextEncoder().encode(BODY.replace("1", "2"));
    await expect(verifyGitHubSignature(SECRET, tampered, nodeSignature(SECRET, bytes))).resolves.toBe(false);
  });

  it("rejects missing, malformed or wrongly prefixed headers", async () => {
    const good = nodeSignature(SECRET, bytes);
    await expect(verifyGitHubSignature(SECRET, bytes, null)).resolves.toBe(false);
    await expect(verifyGitHubSignature(SECRET, bytes, "")).resolves.toBe(false);
    await expect(verifyGitHubSignature(SECRET, bytes, "sha1=deadbeef")).resolves.toBe(false);
    await expect(verifyGitHubSignature(SECRET, bytes, good.replace("sha256=", ""))).resolves.toBe(false);
    await expect(verifyGitHubSignature(SECRET, bytes, "sha256=nothex")).resolves.toBe(false);
    await expect(verifyGitHubSignature(SECRET, bytes, good.slice(0, -2))).resolves.toBe(false);
  });

  it("rejects when the secret is empty", async () => {
    await expect(verifyGitHubSignature("", bytes, nodeSignature("", bytes))).resolves.toBe(false);
  });
});

describe("signature helpers", () => {
  it("hmacSha256Hex matches node:crypto", async () => {
    const expected = createHmac("sha256", SECRET).update(bytes).digest("hex");
    await expect(hmacSha256Hex(SECRET, bytes)).resolves.toBe(expected);
  });

  it("signSha256 returns the sha256= prefixed header", async () => {
    expect(await signSha256(SECRET, bytes)).toBe(nodeSignature(SECRET, bytes));
  });

  it("timingSafeEqual compares strings correctly", () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
    expect(timingSafeEqual("", "")).toBe(true);
  });
});
