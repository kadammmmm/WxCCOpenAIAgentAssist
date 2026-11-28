# Webex Contact Center OpenAI Copilot

Real-time agent assist for Webex Contact Center. Webex Media Forking streams live caller and
agent audio to a small gRPC receiver, which relays it to OpenAI Realtime transcription. A copilot
app turns the transcript into live guidance and pushes it to a widget inside Agent Desktop.

```
Webex Contact Center ──gRPC (TLS 1.3, HTTP/2)──► media-receiver (Fly.io)
  Flow: AgentAccepted → Start Media Stream          │  JWS check on every stream
                                                     │  1 OpenAI Realtime WS per leg ──► OpenAI transcription
                                                     ▼
                                    WSS: transcript text only
                                                     ▼
                                          copilot-app (Render) ──► OpenAI Responses API
                                          Use Case Profiles, live state, summaries
                                                     │ WSS
                                                     ▼
                                   <wxcc-copilot> widget in Agent Desktop
```

Audio never leaves the receiver except to OpenAI, and it is never written to disk.

## Repository

| Path | What it is |
|---|---|
| `apps/media-receiver` | gRPC server built on Cisco's Media Forking sample (`vendor/cisco`), audio codecs, OpenAI transcription relay. Deploys to Fly.io. |
| `apps/copilot-app` | WebSocket hub, Use Case Profiles, OpenAI Responses calls, post-call summary, data source renewal script. Deploys to Render. |
| `apps/copilot-app/profiles` | One JSON file per use case. Add a file to add a use case. |
| `apps/widget` | `<wxcc-copilot>` Web Component (14 KB, no framework), served by the copilot app. |
| `docs/desktop-layout-snippet.json` | Tab and panel to add to your Agent Desktop layout. |
| `test/` | End-to-end test, Webex Media Forking simulator, mock OpenAI, local demo. |
| `render.yaml` | Render Blueprint for the copilot app and the renewal cron job. |

## Try it locally (no Webex or OpenAI account needed)

```bash
npm install
npm run build
npm run demo        # open http://localhost:5555, a simulated call starts after 5 s
npm test            # unit tests
npm run e2e         # full pipeline: fake Webex → receiver → mock OpenAI → app → widget client
```

## Use Case Profiles

A profile decides the prompt, the fields the model returns, which speaker triggers analysis,
and the knowledge snippets it may cite. The widget renders any field, so a new profile needs no
UI change.

Selection order for each call:
1. CAD variable `copilotProfile` set in the flow (for example `billing-retention`)
2. Queue id in `match.queueIds`
3. Queue name in `match.queueNames`
4. The profile with `match.default: true`

Schemas use OpenAI strict structured output: every object needs `additionalProperties: false`
and every property listed in `required`. `npm test` checks this for all profiles.

## Production setup

### 1. Webex
1. Confirm the org has the Media Forking entitlement (`A-FLEX-MEDSTRM` or `E3CE-MEDSTRM`).
2. Create a Service App in Webex for Developers with scopes `spark-admin:datasource_read` and
   `spark-admin:datasource_write`. Set the data exchange domain to a domain you own and select the
   Media Forking schema. Have a Full Admin authorize it in Control Hub.
3. Point a hostname you own (for example `media.yourdomain.com`) at the receiver and add a
   certificate on Fly: `fly certs add media.yourdomain.com -a wxcc-media-receiver`.
4. Register the data source: fill in `apps/copilot-app/.env`, then
   `npm run build && npm run datasource --workspace apps/copilot-app -- register`.
   Keep the returned id as `DATASOURCE_ID`.
5. In Flow Designer: `AgentAccepted` → `Start Media Stream` (Media destination: your Service App).
   Optionally set the `copilotProfile` CAD variable earlier in the flow.
6. Add `docs/desktop-layout-snippet.json` to your Agent Desktop layout's panel tabs.

### 2. Media receiver on Fly.io
```bash
fly secrets set -a wxcc-media-receiver \
  JWS_ISSUERS=... JWS_AUDIENCE=... JWS_SUBJECT=... CUSTOMER_ORG_ID=... \
  MEDIA_FORKING_SCHEMA_ID=... DATASOURCE_URL=https://media.yourdomain.com \
  OPENAI_API_KEY=... COPILOT_INGEST_URL=wss://YOUR-COPILOT-APP.onrender.com/ingest \
  INGEST_SHARED_SECRET=...
npm run deploy:receiver
```
Fly's edge terminates TLS 1.3 with ALPN `h2` and forwards cleartext HTTP/2 to the gRPC server.
The Machine never auto-stops. Deploy outside business hours: a restart ends in-flight streams,
and Webex does not resend audio.

### 3. Copilot app on Render
Push this repo to GitHub, then in Render choose **New → Blueprint** and select the repo.
Fill in the secret values it asks for. Use the same `INGEST_SHARED_SECRET` as the receiver.

## Security model
- **Webex → receiver:** Webex-signed JWS checked on every RPC (issuer allowlist before key
  fetch, RS256 signature, expiry, audience, subject, data source URL, schema, org).
- **Receiver → app:** shared secret in the `Authorization` header over TLS.
- **Widget → app:** the agent's own Webex access token from Agent Desktop, sent as the first
  WebSocket message (never in a URL) and verified with Webex `/people/me`. Only orgs in
  `ALLOWED_ORG_IDS` and origins in `ALLOWED_WIDGET_ORIGINS` (Agent Desktop by default) are allowed.
  An agent can only see interactions from their own org.
- **AI actions:** recommendations only. Nothing is executed on the customer's behalf.

## Known gaps and next steps
- **Verify on a real call:** that Media Forking `conversation_id` equals the Desktop
  `interactionId`, and the exact `taskSelected` field paths for queue name and CAD variables.
- **Per-agent authorization:** the app checks the agent's org, not that the agent owns the
  interaction. Add a WxCC Tasks API check for production.
- **Single instance:** live state is in memory. Add Redis (Render Key Value) before running
  more than one copilot-app instance.
- **Models (tested live on 2026-11-28):** transcription defaults to `gpt-live-transcribe`
  (first words in about 1.3 s; the receiver splits utterances itself because this model rejects
  server turn detection). `gpt-4o-transcribe` also works and uses OpenAI's server VAD. Live
  guidance and summaries default to `gpt-5.4-mini` (about 2 to 3 s per insight, versus 7 to 10 s
  for `gpt-5-mini`). All are set by environment variable.
- **Knowledge:** profiles carry small inline snippets. Swap in retrieval (pgvector or OpenAI
  file search) when the knowledge base grows.
