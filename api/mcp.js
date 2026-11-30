// Minimal MCP server (Streamable HTTP, JSON responses) for Interakt WhatsApp.
// Env: INTERAKT_API_KEY (from Interakt > Settings > Developer Settings), CONNECTOR_SECRET.

import { recordSend, getMessages, phoneHistory, campaignReport, recent } from "../lib/store.js";

const INTERAKT = "https://api.interakt.ai/v1/public";

const TOOLS = [
  {
    name: "send_whatsapp_template",
    description:
      "Send one Meta-approved WhatsApp template to a single customer via Interakt. Phone can be any Indian format (+91..., 0..., 10 digits) or full international with +.",
    inputSchema: {
      type: "object",
      properties: {
        phone: { type: "string" },
        template_name: { type: "string", description: "Exact template code name in Interakt" },
        language_code: { type: "string", default: "en" },
        body_values: { type: "array", items: { type: "string" }, description: "Values for {{1}}, {{2}}... in order" },
        header_values: { type: "array", items: { type: "string" } },
        button_values: {
          type: "object",
          description: 'Dynamic button values keyed by button index, e.g. {"0": ["checkout-token"]}',
        },
        callback_data: { type: "string" },
      },
      required: ["phone", "template_name"],
    },
  },
  {
    name: "send_whatsapp_template_bulk",
    description:
      "Send one template to up to 100 customers. Duplicate phone numbers are skipped. Returns per-recipient success/failure.",
    inputSchema: {
      type: "object",
      properties: {
        template_name: { type: "string" },
        language_code: { type: "string", default: "en" },
        recipients: {
          type: "array",
          maxItems: 100,
          items: {
            type: "object",
            properties: {
              phone: { type: "string" },
              body_values: { type: "array", items: { type: "string" } },
              header_values: { type: "array", items: { type: "string" } },
              button_values: { type: "object" },
            },
            required: ["phone"],
          },
        },
        callback_data: { type: "string" },
      },
      required: ["template_name", "recipients"],
    },
  },
  {
    name: "upsert_contact",
    description: "Create or update a contact in Interakt with name, email and tags (e.g. 'abandoned-checkout').",
    inputSchema: {
      type: "object",
      properties: {
        phone: { type: "string" },
        name: { type: "string" },
        email: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        traits: { type: "object", description: "Extra custom traits" },
      },
      required: ["phone"],
    },
  },
  {
    name: "get_message_status",
    description:
      "Delivery status (Queued/Sent/Delivered/Read/Failed, timestamps, failure reason and error code) for message ids, or the recent message history of one phone number.",
    inputSchema: {
      type: "object",
      properties: {
        message_ids: { type: "array", items: { type: "string" } },
        phone: { type: "string" },
        limit: { type: "number", default: 20 },
      },
    },
  },
  {
    name: "campaign_report",
    description:
      "Aggregate delivery report for every message sent with a given callback_data tag: counts by status plus the failed numbers with reasons.",
    inputSchema: {
      type: "object",
      properties: { callback_data: { type: "string" } },
      required: ["callback_data"],
    },
  },
  {
    name: "recent_activity",
    description:
      "Latest sends and webhook events across all customers (newest first), and when the last webhook arrived. Use list='inbox' for non-status events such as incoming messages or button clicks, if Interakt sends them.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "number", default: 30 }, list: { type: "string", enum: ["recent", "inbox"], default: "recent" } },
    },
  },
  {
    name: "track_event",
    description: "Log an event against a contact in Interakt (can trigger Interakt event-based campaigns).",
    inputSchema: {
      type: "object",
      properties: {
        phone: { type: "string" },
        event: { type: "string" },
        traits: { type: "object" },
      },
      required: ["phone", "event"],
    },
  },
];

export function normalizePhone(raw) {
  const s = String(raw || "").trim();
  const intl = s.startsWith("+");
  let d = s.replace(/\D/g, "");
  if (!d) throw new Error(`Invalid phone: ${raw}`);
  if (!intl) {
    d = d.replace(/^0+/, "");
    if (d.length === 10) return { countryCode: "+91", phoneNumber: d };
    if (d.length === 12 && d.startsWith("91")) return { countryCode: "+91", phoneNumber: d.slice(2) };
    throw new Error(`Cannot parse phone without country code: ${raw}`);
  }
  if (d.startsWith("91") && d.length === 12) return { countryCode: "+91", phoneNumber: d.slice(2) };
  if (d.startsWith("1") && d.length === 11) return { countryCode: "+1", phoneNumber: d.slice(1) };
  if (d.startsWith("44")) return { countryCode: "+44", phoneNumber: d.slice(2) };
  if (d.startsWith("971")) return { countryCode: "+971", phoneNumber: d.slice(3) };
  throw new Error(`Unsupported country code in ${raw}; pass Indian, US, UK or UAE numbers`);
}

async function interakt(path, body) {
  const key = process.env.INTERAKT_API_KEY;
  if (!key) throw new Error("INTERAKT_API_KEY is not set");
  const r = await fetch(`${INTERAKT}${path}`, {
    method: "POST",
    headers: { Authorization: `Basic ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!r.ok || json.result === false) {
    throw new Error(`Interakt ${r.status}: ${json.message || text.slice(0, 300)}`);
  }
  return json;
}

function templateBody(p, args, rcpt = {}) {
  const template = { name: args.template_name, languageCode: args.language_code || "en" };
  const body = rcpt.body_values ?? args.body_values;
  const header = rcpt.header_values ?? args.header_values;
  const buttons = rcpt.button_values ?? args.button_values;
  if (body?.length) template.bodyValues = body.map(String);
  if (header?.length) template.headerValues = header.map(String);
  if (buttons && Object.keys(buttons).length) template.buttonValues = buttons;
  const out = { ...p, type: "Template", template };
  if (args.callback_data) out.callbackData = args.callback_data;
  return out;
}

async function remember(p, args, rcpt, res) {
  try {
    return await recordSend({
      id: res.id, phone: p.countryCode + p.phoneNumber, template: args.template_name,
      callback: args.callback_data, bodyValues: rcpt?.body_values ?? args.body_values,
    });
  } catch (e) {
    console.error("recordSend failed", e);
    return false;
  }
}

async function callTool(name, args = {}) {
  switch (name) {
    case "send_whatsapp_template": {
      const p = normalizePhone(args.phone);
      const res = await interakt("/message/", templateBody(p, args));
      const tracked = await remember(p, args, null, res);
      return { sent_to: p.countryCode + p.phoneNumber, message_id: res.id ?? null, status_tracking: tracked, response: res };
    }
    case "get_message_status": {
      if (args.message_ids?.length) return { messages: await getMessages(args.message_ids) };
      if (args.phone) return await phoneHistory(normalizePhone(args.phone).countryCode + normalizePhone(args.phone).phoneNumber, args.limit || 20);
      throw new Error("Pass message_ids or phone");
    }
    case "campaign_report":
      return await campaignReport(args.callback_data);
    case "recent_activity":
      return await recent(Math.min(args.limit || 30, 200), args.list === "inbox" ? "inbox" : "recent");
    case "send_whatsapp_template_bulk": {
      const list = args.recipients || [];
      if (list.length > 100) throw new Error("Max 100 recipients per call");
      const seen = new Set();
      const results = [];
      for (const r of list) {
        try {
          const p = normalizePhone(r.phone);
          const k = p.countryCode + p.phoneNumber;
          if (seen.has(k)) { results.push({ phone: r.phone, status: "skipped_duplicate" }); continue; }
          seen.add(k);
          const res = await interakt("/message/", templateBody(p, args, r));
          await remember(p, args, r, res);
          results.push({ phone: k, status: "sent", message_id: res.id ?? null });
        } catch (e) {
          results.push({ phone: r.phone, status: "failed", error: String(e.message || e) });
        }
      }
      const count = (s) => results.filter((x) => x.status === s).length;
      return { sent: count("sent"), failed: count("failed"), skipped: count("skipped_duplicate"), results };
    }
    case "upsert_contact": {
      const p = normalizePhone(args.phone);
      const traits = { ...(args.traits || {}) };
      if (args.name) traits.name = args.name;
      if (args.email) traits.email = args.email;
      const body = { ...p, traits };
      if (args.tags?.length) body.tags = args.tags;
      return await interakt("/track/users/", body);
    }
    case "track_event": {
      const p = normalizePhone(args.phone);
      return await interakt("/track/events/", { ...p, event: args.event, traits: args.traits || {} });
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleRpc(msg) {
  const { id, method, params } = msg;
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  if (method === "initialize") {
    return ok({
      protocolVersion: params?.protocolVersion || "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "interakt-whitekailash", version: "1.1.0" },
    });
  }
  if (method === "ping") return ok({});
  if (method === "tools/list") return ok({ tools: TOOLS });
  if (method === "tools/call") {
    try {
      const out = await callTool(params?.name, params?.arguments);
      return ok({ content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
    } catch (e) {
      return ok({ isError: true, content: [{ type: "text", text: String(e.message || e) }] });
    }
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
}

export default async function handler(req, res) {
  const url = new URL(req.url, "http://x");
  const secret = process.env.CONNECTOR_SECRET;
  if (!secret || url.searchParams.get("key") !== secret) {
    res.statusCode = 401;
    return res.end("Unauthorized");
  }
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("Allow", "POST");
    return res.end("Method Not Allowed");
  }
  let body = req.body;
  if (typeof body === "string") body = JSON.parse(body || "null");
  const batch = Array.isArray(body);
  const msgs = batch ? body : [body];
  const replies = [];
  for (const m of msgs) {
    if (!m || m.id === undefined || m.id === null) continue; // notification
    replies.push(await handleRpc(m));
  }
  if (!replies.length) {
    res.statusCode = 202;
    return res.end();
  }
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(batch ? replies : replies[0]));
}
