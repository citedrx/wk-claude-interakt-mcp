# claude-interakt-mcp

Lets Claude send WhatsApp templates and manage contacts in Interakt for White Kailash.

Tools: `send_whatsapp_template`, `send_whatsapp_template_bulk` (max 100), `upsert_contact`, `track_event`,
`get_message_status`, `campaign_report`, `recent_activity`.

Delivery status (sent / delivered / read / failed + reason) arrives from Interakt via webhook at `/api/webhook`
and is stored in Upstash Redis.

## Deploy on Vercel
1. Push this folder to a new GitHub repo.
2. Vercel → Add New → Project → import the repo. Framework preset: **Other**. No build command needed.
3. Settings → Environment Variables:
   - `INTERAKT_API_KEY` — Interakt → Settings → Developer Settings → API key (paste exactly as shown)
   - `CONNECTOR_SECRET` — a long random string (keep private)
   - `WEBHOOK_SECRET` — a long random string; paste the same value as the Secret Key in Interakt's webhook settings
4. Storage → connect **Upstash for Redis** (free) to this project. It adds `KV_REST_API_URL` / `KV_REST_API_TOKEN` automatically.
5. Redeploy after adding the variables.

## Interakt webhook
Interakt → Settings → Developer Settings → Webhooks:
- URL: `https://<your-project>.vercel.app/api/webhook`
- Secret key: the `WEBHOOK_SECRET` value
- Enable the delivery-status events for messages sent via API

## Connect to Claude
claude.ai → Settings → Connectors → Add custom connector:

    https://<your-project>.vercel.app/api/mcp?key=<CONNECTOR_SECRET>

Anyone with this URL can message your customers. Keep it private.

## Notes
- WhatsApp only allows Meta-approved templates for customers who haven't messaged you in the last 24 hours.
- Template and automation setup happens in the Interakt dashboard; the API can't create templates.
