// Tiny Upstash Redis (REST) client + message-status store. No dependencies.
// Env (set automatically by the Vercel "Upstash for Redis" integration):
//   KV_REST_API_URL + KV_REST_API_TOKEN   or   UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN

const TTL = 60 * 60 * 24 * 120; // keep message records 120 days
const RANK = { Queued: 0, Sent: 1, Delivered: 2, Read: 3, Failed: 4 };

export function storeConfigured() {
  return Boolean(url() && token());
}
const url = () => process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const token = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

export async function redis(commands) {
  if (!storeConfigured()) throw new Error("Status store not configured (connect Upstash Redis to the Vercel project)");
  const r = await fetch(`${url()}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands),
  });
  if (!r.ok) throw new Error(`Redis ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const out = await r.json();
  return out.map((x) => {
    if (x.error) throw new Error(`Redis: ${x.error}`);
    return x.result;
  });
}

export const digits = (p) => String(p || "").replace(/\D/g, "");
const toObj = (arr) => {
  const o = {};
  for (let i = 0; arr && i < arr.length; i += 2) o[arr[i]] = arr[i + 1];
  return o;
};
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== ""));

export async function recordSend({ id, phone, template, callback, bodyValues }) {
  if (!id || !storeConfigured()) return false;
  const now = new Date().toISOString();
  const ph = digits(phone);
  const rec = clean({ id, phone: ph, template, callback, status: "Queued", queued_at: now, body: JSON.stringify(bodyValues || []) });
  const ev = JSON.stringify({ t: now, kind: "send", id, phone: ph, template, callback });
  const cmds = [
    ["HSET", `msg:${id}`, ...Object.entries(rec).flat()],
    ["EXPIRE", `msg:${id}`, TTL],
    ["LPUSH", `ph:${ph}`, ev], ["LTRIM", `ph:${ph}`, 0, 49], ["EXPIRE", `ph:${ph}`, TTL],
    ["LPUSH", "recent", ev], ["LTRIM", "recent", 0, 499],
  ];
  if (callback) cmds.push(["SADD", `cb:${callback}`, id], ["EXPIRE", `cb:${callback}`, TTL]);
  await redis(cmds);
  return true;
}

export async function recordWebhook(payload) {
  const now = new Date().toISOString();
  const type = payload?.type || "unknown";
  const data = payload?.data || {};
  const m = data.message || {};
  const ph = digits(data.customer?.channel_phone_number || data.customer?.phone_number);
  const callback = m.meta_data?.source_data?.callback_data;
  const cmds = [["SET", "webhook:last", now]];

  if (type.startsWith("message_api_") || type.startsWith("message_campaign_")) {
    const id = m.id;
    const status = m.message_status;
    const [current] = id ? await redis([["HGET", `msg:${id}`, "status"]]) : [null];
    const keep = current && RANK[current] !== undefined && RANK[status] !== undefined && RANK[current] > RANK[status] && current !== "Failed";
    const rec = clean({
      id, phone: ph || undefined, callback,
      status: keep ? current : status,
      sent_at: m.received_at_utc, delivered_at: m.delivered_at_utc, seen_at: m.seen_at_utc,
      failure_reason: m.channel_failure_reason, error_code: m.channel_error_code,
      updated_at: now,
    });
    if (id) {
      cmds.push(["HSET", `msg:${id}`, ...Object.entries(rec).flat()], ["EXPIRE", `msg:${id}`, TTL]);
      if (callback) cmds.push(["SADD", `cb:${callback}`, id], ["EXPIRE", `cb:${callback}`, TTL]);
    }
    const ev = JSON.stringify(clean({ t: now, kind: type, id, phone: ph, status, reason: m.channel_failure_reason, code: m.channel_error_code }));
    cmds.push(["LPUSH", "recent", ev], ["LTRIM", "recent", 0, 499]);
    if (ph) cmds.push(["LPUSH", `ph:${ph}`, ev], ["LTRIM", `ph:${ph}`, 0, 49], ["EXPIRE", `ph:${ph}`, TTL]);
  } else {
    // Incoming messages, button clicks or other event types: keep a compact copy.
    let text = m.message;
    if (typeof text === "string" && text.length > 500) text = text.slice(0, 500);
    const ev = JSON.stringify(clean({ t: now, kind: type, id: m.id, phone: ph, text, content_type: m.message_content_type }));
    cmds.push(["LPUSH", "recent", ev], ["LTRIM", "recent", 0, 499], ["LPUSH", "inbox", ev], ["LTRIM", "inbox", 0, 499]);
    if (ph) cmds.push(["LPUSH", `ph:${ph}`, ev], ["LTRIM", `ph:${ph}`, 0, 49], ["EXPIRE", `ph:${ph}`, TTL]);
  }
  await redis(cmds);
}

export async function getMessages(ids) {
  if (!ids.length) return [];
  const res = await redis(ids.map((id) => ["HGETALL", `msg:${id}`]));
  return res.map((r, i) => ({ id: ids[i], ...toObj(r) }));
}

export async function phoneHistory(phone, limit = 20) {
  const ph = digits(phone);
  const [events] = await redis([["LRANGE", `ph:${ph}`, 0, limit - 1]]);
  const parsed = (events || []).map((e) => JSON.parse(e));
  const ids = [...new Set(parsed.filter((e) => e.kind === "send").map((e) => e.id))];
  return { phone: ph, messages: await getMessages(ids), events: parsed };
}

export async function campaignReport(callback) {
  const [ids] = await redis([["SMEMBERS", `cb:${callback}`]]);
  const msgs = await getMessages(ids || []);
  const counts = {};
  for (const m of msgs) counts[m.status || "Unknown"] = (counts[m.status || "Unknown"] || 0) + 1;
  return {
    callback, total: msgs.length, counts,
    failed: msgs.filter((m) => m.status === "Failed").map((m) => ({ phone: m.phone, reason: m.failure_reason, code: m.error_code })),
    messages: msgs.map((m) => ({ id: m.id, phone: m.phone, status: m.status, sent_at: m.sent_at, delivered_at: m.delivered_at, seen_at: m.seen_at })),
  };
}

export async function recent(limit = 30, list = "recent") {
  const [events, last] = await redis([["LRANGE", list, 0, limit - 1], ["GET", "webhook:last"]]);
  return { last_webhook_received: last || "never", events: (events || []).map((e) => JSON.parse(e)) };
}
