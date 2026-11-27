// Registers and renews the Media Forking data source with the Webex Data Sources API.
//
//   npm run datasource -- list
//   npm run datasource -- register
//   npm run datasource -- renew        (run at least every 24 hours; Render cron runs it every 12)
//
// Uses the Service App's org-specific refresh token to mint an access token each run.
// Required env: WEBEX_CLIENT_ID, WEBEX_CLIENT_SECRET, WEBEX_SERVICE_APP_REFRESH_TOKEN,
//   MEDIA_FORKING_SCHEMA_ID, DATASOURCE_URL, JWS_AUDIENCE, JWS_SUBJECT
// For renew also: DATASOURCE_ID (printed by register).

import { randomUUID } from 'node:crypto';

const API = process.env.WEBEX_API_BASE ?? 'https://webexapis.com/v1';

function need(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`Missing required environment variable ${name}`);
    process.exit(2);
  }
  return value;
}

async function accessToken(): Promise<string> {
  const res = await fetch(`${API}/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: need('WEBEX_CLIENT_ID'),
      client_secret: need('WEBEX_CLIENT_SECRET'),
      refresh_token: need('WEBEX_SERVICE_APP_REFRESH_TOKEN'),
    }),
  });
  if (!res.ok) throw new Error(`Token refresh failed (${res.status}): ${await res.text()}`);
  const json = (await res.json()) as { access_token: string; refresh_token?: string; refresh_token_expires_in?: number };
  if (json.refresh_token && json.refresh_token !== process.env.WEBEX_SERVICE_APP_REFRESH_TOKEN) {
    console.warn('Webex issued a new refresh token. Update WEBEX_SERVICE_APP_REFRESH_TOKEN before the old one expires.');
  }
  return json.access_token;
}

function payload(status?: 'active' | 'disabled') {
  return {
    schemaId: need('MEDIA_FORKING_SCHEMA_ID'),
    url: need('DATASOURCE_URL'),
    audience: need('JWS_AUDIENCE'),
    subject: need('JWS_SUBJECT'),
    // A fresh nonce on every registration and renewal, as the Media Forking guide requires.
    nonce: randomUUID(),
    tokenLifetimeMinutes: Number(process.env.DATASOURCE_TOKEN_LIFETIME_MINUTES ?? 1440),
    ...(status ? { status } : {}),
  };
}

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} failed (${res.status}): ${text}`);
  return text ? JSON.parse(text) : {};
}

const command = process.argv[2];
const token = await accessToken();

switch (command) {
  case 'list': {
    const result = await call('GET', '/dataSources', token);
    console.log(JSON.stringify(result, null, 2));
    break;
  }
  case 'register': {
    const result = await call('POST', '/dataSources', token, payload());
    console.log(JSON.stringify(result, null, 2));
    console.log(`\nSet DATASOURCE_ID=${result.id} on the cron job so renewals update this registration.`);
    break;
  }
  case 'renew': {
    const id = need('DATASOURCE_ID');
    const result = await call('PUT', `/dataSources/${encodeURIComponent(id)}`, token, payload('active'));
    console.log(JSON.stringify({ event: 'datasource_renewed', id, tokenExpiryTime: result.tokenExpiryTime ?? null }));
    break;
  }
  default:
    console.error('Usage: npm run datasource -- <list|register|renew>');
    process.exit(2);
}
