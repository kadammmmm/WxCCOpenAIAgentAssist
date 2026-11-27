// Verifies the agent behind a widget connection using the Webex access token that
// Agent Desktop already holds ($STORE.auth.accessToken). No separate login is needed.

import { createHash } from 'node:crypto';

export interface AgentIdentity {
  personId: string;
  orgUuid: string;
  name: string;
}

interface CacheEntry {
  identity: AgentIdentity;
  expires: number;
}

const CACHE_MS = 5 * 60 * 1000;

/** Webex REST ids are base64 of "ciscospark://<region>/<TYPE>/<uuid>". Media Forking uses the bare uuid. */
export function webexIdToUuid(id: string): string {
  if (/^[0-9a-f-]{36}$/i.test(id)) return id.toLowerCase();
  try {
    const decoded = Buffer.from(id, 'base64').toString('utf8');
    const uuid = decoded.split('/').pop();
    if (uuid && /^[0-9a-f-]{36}$/i.test(uuid)) return uuid.toLowerCase();
  } catch {
    /* fall through */
  }
  return id.toLowerCase();
}

export class AgentAuthenticator {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly mode: 'webex' | 'insecure-dev',
    private readonly webexApiBase: string,
    private readonly allowedOrgIds: string[],
  ) {}

  async verify(token: string): Promise<AgentIdentity> {
    if (typeof token !== 'string' || token.length < 10 || token.length > 4096) throw new Error('Invalid token');

    if (this.mode === 'insecure-dev') {
      return { personId: 'dev-agent', orgUuid: process.env.DEV_ORG_ID ?? 'dev-org', name: 'Dev Agent' };
    }

    const key = createHash('sha256').update(token).digest('hex');
    const cached = this.cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.identity;

    const res = await fetch(`${this.webexApiBase}/people/me`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 401 || res.status === 403) throw new Error('Webex rejected the token');
    if (!res.ok) throw new Error(`Webex identity check failed (${res.status})`);
    const me = (await res.json()) as { id: string; orgId: string; displayName?: string };
    const identity: AgentIdentity = {
      personId: me.id,
      orgUuid: webexIdToUuid(me.orgId),
      name: me.displayName ?? 'Agent',
    };
    if (this.allowedOrgIds.length && !this.allowedOrgIds.includes(identity.orgUuid)) {
      throw new Error('Organization is not enabled for this copilot');
    }
    this.cache.set(key, { identity, expires: Date.now() + CACHE_MS });
    if (this.cache.size > 5000) this.cache.delete(this.cache.keys().next().value!);
    return identity;
  }
}
