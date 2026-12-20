/**
 * notify-router Worker entry point.
 *
 * POST /gh        GitHub webhook receiver (verified, idempotent, fast ack)
 * GET  /health    liveness probe
 * scheduled()     D1 outbox retry (cron trigger in wrangler.toml)
 */
import type { Env } from "./types";
import { verifyGitHubSignature } from "./signature";
import { recordDelivery, processDelivery, retryOutbox, type DeliveryInput } from "./delivery";
import { handleApi } from "./api";
import { resolveGithubWebhookSecret } from "./settings";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });

export async function handleGitHubWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const secret = await resolveGithubWebhookSecret(env);
  if (!secret) {
    console.error("notify-router: GITHUB_WEBHOOK_SECRET is not configured");
    return json({ error: "webhook_secret_not_configured" }, 500);
  }

  // Verify against the exact raw body bytes.
  const raw = new Uint8Array(await request.arrayBuffer());
  const signature = request.headers.get("X-Hub-Signature-256");
  const valid = await verifyGitHubSignature(secret, raw, signature);
  if (!valid) {
    return json({ error: "invalid_signature" }, 401);
  }

  const event = request.headers.get("X-GitHub-Event");
  if (!event) return json({ error: "missing_event" }, 400);

  if (event === "ping") {
    return json({ status: "pong" }, 200);
  }

  const deliveryId = request.headers.get("X-GitHub-Delivery");
  if (!deliveryId) return json({ error: "missing_delivery" }, 400);

  let payload: any;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const action = typeof payload?.action === "string" ? payload.action : null;
  const repo = typeof payload?.repository?.full_name === "string" ? payload.repository.full_name : null;
  const receivedAt = new Date().toISOString();

  const delivery: DeliveryInput = { deliveryId, event, action, repo, payload, receivedAt };

  let isNew: boolean;
  try {
    isNew = await recordDelivery(env.DB, delivery);
  } catch (err) {
    console.error("notify-router: failed to record delivery", err);
    return json({ error: "storage_unavailable" }, 500);
  }

  if (!isNew) {
    return json({ status: "duplicate", delivery_id: deliveryId }, 200);
  }

  // Ack immediately; routing/rendering/sending happens after the response.
  ctx.waitUntil(
    processDelivery(env, env.DB, delivery).catch((err) => {
      console.error("notify-router: delivery processing failed", { deliveryId, error: String(err) });
    }),
  );

  return json({ status: "accepted", delivery_id: deliveryId }, 200);
}

export async function handleScheduled(env: Env, ctx: ExecutionContext): Promise<void> {
  ctx.waitUntil(
    retryOutbox(env, env.DB)
      .then((summary) => {
        console.log("notify-router: outbox retry", JSON.stringify(summary));
      })
      .catch((err) => {
        console.error("notify-router: outbox retry failed", err);
      }),
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/gh" && request.method === "POST") {
      return handleGitHubWebhook(request, env, ctx);
    }
    if (url.pathname === "/health" && request.method === "GET") {
      return json({ ok: true, service: "notify-router" }, 200);
    }
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      return handleApi(request, env);
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return json({ error: "not_found" }, 404);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleScheduled(env, ctx);
  },
};
