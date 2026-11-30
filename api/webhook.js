// Receives Interakt webhooks (delivery status: sent / delivered / read / failed, and any other event types).
// Interakt -> Settings -> Developer Settings -> Webhook URL: https://<project>.vercel.app/api/webhook
// Secret key there must equal the WEBHOOK_SECRET env var. Requests are verified with the Interakt-Signature header.

import crypto from "node:crypto";
import { recordWebhook } from "../lib/store.js";

async function rawBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === "string") return Buffer.from(req.body);
  const chunks = [];
  for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  return Buffer.concat(chunks);
}

export function validSignature(raw, header, secret) {
  if (!header || !secret) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(header).trim());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    res.statusCode = 200;
    return res.end("ok");
  }
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end("Method Not Allowed");
  }
  const secret = process.env.WEBHOOK_SECRET;
  const raw = await rawBody(req);
  if (!validSignature(raw, req.headers["interakt-signature"], secret)) {
    res.statusCode = 401;
    return res.end("Invalid signature");
  }
  try {
    await recordWebhook(JSON.parse(raw.toString("utf8") || "{}"));
    res.statusCode = 200;
    res.end("ok");
  } catch (e) {
    console.error("webhook store error", e);
    res.statusCode = 200; // acknowledge anyway; Interakt does not retry
    res.end("stored-error");
  }
}

export const config = { api: { bodyParser: false } };
