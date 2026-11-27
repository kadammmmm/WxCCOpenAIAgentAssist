// <wxcc-copilot> Agent Desktop widget.
//
// Desktop layout passes:
//   attributes: server-url (wss://...), cad-profile-variable (default "copilotProfile")
//   properties: accessToken ($STORE.auth.accessToken), task ($STORE.agentContact.taskSelected),
//               darkmode ($STORE.app.darkMode)

import { styles } from './styles.js';

type Role = 'CALLER' | 'AGENT';
type Status = 'waiting' | 'live' | 'ended';
interface Utterance { id: string; role: Role; text: string; at: number }
interface Insight { data: Record<string, unknown>; generatedAt: number; latencyMs: number }
type Tab = 'assist' | 'transcript' | 'summary';

interface TaskInfo { interactionId: string; queueId?: string; queueName?: string; profileId?: string }

const KNOWN_KEYS = new Set([
  'customerNeed', 'intent', 'sentiment', 'escalationRisk', 'churnRisk', 'suggestedResponse', 'nextBestAction',
  'missingInformation', 'knowledgeRefs', 'alerts', 'complianceChecklist',
]);

const LEVEL_TONE: Record<string, string> = {
  low: 'good', medium: 'warn', high: 'bad', positive: 'good', neutral: '', frustrated: 'warn', angry: 'bad',
  resolved: 'good', unresolved: 'warn', escalated: 'bad', follow_up_required: 'warn', negative: 'bad',
};

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, string | boolean | ((e: Event) => void)> = {},
  ...children: Array<Node | string | null | undefined | false>
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (typeof v === 'function') el.addEventListener(k.replace(/^on/, ''), v as EventListener);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false) el.setAttribute(k, v);
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const label = (key: string) => key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());

function readTask(task: unknown, cadVar: string): TaskInfo | undefined {
  if (!task || typeof task !== 'object') return undefined;
  const t = task as Record<string, any>;
  const interaction = (t.interaction ?? {}) as Record<string, any>;
  const interactionId = t.interactionId ?? interaction.interactionId;
  if (typeof interactionId !== 'string' || !interactionId) return undefined;
  const media = t.mediaType ?? interaction.mediaType;
  if (media && media !== 'telephony') return undefined;
  const cpd = (interaction.callProcessingDetails ?? {}) as Record<string, any>;
  const cad = interaction.callAssociatedData?.[cadVar];
  const profileId = typeof cad === 'object' ? cad?.value : cad;
  return {
    interactionId,
    queueId: cpd.QueueId ?? t.queueId,
    queueName: cpd.virtualTeamName ?? t.queueName,
    profileId: typeof profileId === 'string' && profileId ? profileId : undefined,
  };
}

class WxccCopilot extends HTMLElement {
  static observedAttributes = ['server-url', 'cad-profile-variable'];

  private shadow = this.attachShadow({ mode: 'open' });
  private ws: WebSocket | undefined;
  private connState: 'idle' | 'connecting' | 'ready' | 'error' = 'idle';
  private connError = '';
  private retry = 0;
  private retryTimer: number | undefined;
  private _token = '';
  private current: TaskInfo | undefined;
  private tab: Tab = 'assist';

  // Per-interaction view state
  private profileName = '';
  private status: Status = 'waiting';
  private transcript: Utterance[] = [];
  private partials = new Map<string, { role: Role; text: string }>();
  private insight: Insight | undefined;
  private summary: Record<string, unknown> | undefined;
  private thinking = false;
  private lastError = '';

  // ----- Properties set by Agent Desktop -----
  set accessToken(value: string) {
    const changed = value && value !== this._token;
    this._token = value ?? '';
    if (changed) this.reconnect();
  }
  get accessToken() { return this._token; }

  set task(value: unknown) {
    const next = readTask(value, this.getAttribute('cad-profile-variable') ?? 'copilotProfile');
    if (next?.interactionId === this.current?.interactionId) return;
    if (this.current) this.send({ type: 'unsubscribe', interactionId: this.current.interactionId });
    this.current = next;
    this.resetView();
    if (next) this.send({ type: 'subscribe', ...next });
    this.render();
  }

  set darkmode(value: unknown) {
    this.toggleAttribute('dark', value === true || value === 'true');
  }

  connectedCallback() {
    // Desktop may assign properties before this element is defined; re-apply them through the setters.
    for (const prop of ['accessToken', 'task', 'darkmode'] as const) {
      if (Object.prototype.hasOwnProperty.call(this, prop)) {
        const value = (this as any)[prop];
        delete (this as any)[prop];
        (this as any)[prop] = value;
      }
    }
    this.render();
    this.reconnect();
  }

  disconnectedCallback() {
    clearTimeout(this.retryTimer);
    this.ws?.close(1000);
    this.ws = undefined;
  }

  attributeChangedCallback() {
    if (this.isConnected) this.reconnect();
  }

  // ----- Connection -----
  private reconnectQueued = false;

  /** Coalesces token, attribute and upgrade changes made in the same tick into one connection. */
  private reconnect() {
    if (this.reconnectQueued) return;
    this.reconnectQueued = true;
    queueMicrotask(() => {
      this.reconnectQueued = false;
      this.connectNow();
    });
  }

  private connectNow() {
    clearTimeout(this.retryTimer);
    const base = this.getAttribute('server-url');
    if (!base || !this._token || !this.isConnected) return;
    this.ws?.close(1000);
    this.connState = 'connecting';
    this.render();
    const ws = new WebSocket(`${base.replace(/\/$/, '')}/agent`);
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: this._token }));
    ws.onmessage = (e) => this.onMessage(JSON.parse(e.data));
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.connState = 'error';
      this.connError = e.code === 4003 ? 'Not authorized' : 'Reconnecting…';
      this.render();
      if (e.code === 4003) return;
      const delay = Math.min(1000 * 2 ** this.retry++, 15000);
      this.retryTimer = window.setTimeout(() => this.reconnect(), delay);
    };
  }

  private send(msg: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN && this.connState === 'ready') this.ws.send(JSON.stringify(msg));
  }

  private onMessage(msg: any) {
    if (msg.type === 'ready') {
      this.connState = 'ready';
      this.retry = 0;
      if (this.current) this.send({ type: 'subscribe', ...this.current });
      this.render();
      return;
    }
    if (msg.interactionId && msg.interactionId !== this.current?.interactionId) return;
    switch (msg.type) {
      case 'snapshot':
        this.profileName = msg.profile.name;
        this.status = msg.status;
        this.transcript = msg.transcript;
        this.insight = msg.insight;
        this.summary = msg.summary;
        break;
      case 'status':
        this.status = msg.status;
        if (msg.status === 'ended' && !this.summary) this.tab = 'summary';
        break;
      case 'utterance':
        this.partials.delete(msg.utterance.id);
        this.transcript = [...this.transcript, msg.utterance];
        break;
      case 'partial':
        this.partials.set(msg.itemId, { role: msg.role, text: msg.text });
        if (this.tab !== 'transcript') return; // avoid re-rendering other tabs on every delta
        break;
      case 'insight':
        this.insight = msg.insight;
        this.lastError = '';
        break;
      case 'summary':
        this.summary = msg.summary;
        break;
      case 'thinking':
        this.thinking = msg.thinking;
        break;
      case 'error':
        this.lastError = msg.message;
        break;
    }
    this.render();
  }

  private resetView() {
    this.profileName = '';
    this.status = 'waiting';
    this.transcript = [];
    this.partials.clear();
    this.insight = undefined;
    this.summary = undefined;
    this.thinking = false;
    this.lastError = '';
    this.tab = 'assist';
  }

  // ----- Rendering -----
  private render() {
    const scroller = this.shadow.querySelector('main');
    const atBottom = scroller ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40 : true;

    const dotClass =
      this.connState === 'error' ? 'error' : this.connState !== 'ready' ? 'connecting' : this.status === 'live' ? 'live' : '';
    const statusText =
      this.connState === 'connecting' ? 'Connecting…'
      : this.connState === 'error' ? this.connError
      : !this._token || !this.getAttribute('server-url') ? 'Not configured'
      : !this.current ? 'Waiting for a call'
      : this.status === 'live' ? 'Live' : this.status === 'ended' ? 'Call ended' : 'Waiting for audio';

    const tabBtn = (id: Tab, text: string) =>
      h('button', { role: 'tab', 'aria-selected': String(this.tab === id), onclick: () => { this.tab = id; this.render(); } }, text);

    const body =
      !this.current ? h('div', { class: 'empty' }, 'Answer a voice call to see live assistance here.')
      : this.tab === 'assist' ? this.renderAssist()
      : this.tab === 'transcript' ? this.renderTranscript()
      : this.renderSummary();

    const root = h('div', { class: 'root' },
      h('header', {},
        h('span', { class: `dot ${dotClass}`, 'aria-hidden': 'true' }),
        h('span', { class: 'title' }, 'OpenAI Copilot'),
        h('span', { class: 'status-text' }, statusText),
        h('span', { class: 'profile', title: this.profileName }, this.profileName),
      ),
      h('nav', { role: 'tablist' }, tabBtn('assist', 'Assist'), tabBtn('transcript', 'Transcript'), tabBtn('summary', 'Summary')),
      h('main', {}, body),
      h('div', { class: 'disclaimer' }, 'AI recommendations only. No action has been taken on the customer’s behalf.'),
    );
    const style = h('style', {}, styles);
    this.shadow.replaceChildren(style, root);

    const main = this.shadow.querySelector('main')!;
    if (this.tab === 'transcript' && atBottom) main.scrollTop = main.scrollHeight;
  }

  private renderAssist(): Node {
    const wrap = document.createDocumentFragment();
    if (this.lastError) wrap.append(h('div', { class: 'meta' }, this.lastError));
    const d = this.insight?.data;
    if (!d) {
      wrap.append(h('div', { class: this.thinking ? 'empty thinking' : 'empty' },
        this.thinking ? 'Analyzing the conversation…' : 'Listening. Insights appear after the caller speaks.'));
      return wrap;
    }

    for (const alert of (d.alerts as string[] | undefined) ?? []) wrap.append(h('div', { class: 'alert', role: 'alert' }, alert));

    const chips = h('div', { class: 'chips' });
    for (const key of ['intent', 'sentiment', 'escalationRisk', 'churnRisk']) {
      const v = d[key];
      if (typeof v !== 'string' || !v) continue;
      const prefix = key === 'escalationRisk' ? 'Escalation: ' : key === 'churnRisk' ? 'Churn: ' : '';
      chips.append(h('span', { class: `chip ${LEVEL_TONE[v] ?? ''}` }, prefix + v.replace(/_/g, ' ')));
    }
    if (d.customerNeed) wrap.append(h('div', { class: 'card' }, h('h3', {}, 'Customer needs'), h('p', {}, String(d.customerNeed)), chips));

    if (d.suggestedResponse) {
      const text = String(d.suggestedResponse);
      const copyBtn = h('button', { class: 'btn', onclick: async () => {
        try { await navigator.clipboard.writeText(text); copyBtn.textContent = 'Copied'; } catch { copyBtn.textContent = 'Copy failed'; }
        setTimeout(() => (copyBtn.textContent = 'Copy'), 1500);
      } }, 'Copy');
      wrap.append(h('div', { class: 'card suggested' }, h('h3', {}, 'Suggested response'), h('p', {}, `“${text}”`), h('div', { class: 'row' }, copyBtn)));
    }
    if (d.nextBestAction) wrap.append(h('div', { class: 'card' }, h('h3', {}, 'Next best action'), h('p', {}, String(d.nextBestAction))));

    const missing = d.missingInformation as string[] | undefined;
    if (missing?.length) wrap.append(h('div', { class: 'card' }, h('h3', {}, 'Still need to collect'), h('ul', {}, ...missing.map((m) => h('li', {}, m)))));

    const checklist = d.complianceChecklist as Array<{ item: string; done: boolean }> | undefined;
    if (checklist?.length) {
      wrap.append(h('div', { class: 'card' }, h('h3', {}, 'Compliance checklist'),
        h('ul', { class: 'check' }, ...checklist.map((c) => h('li', { class: c.done ? 'done' : '' }, c.item)))));
    }

    const refs = d.knowledgeRefs as Array<{ id: string; title: string; why: string }> | undefined;
    if (refs?.length) {
      wrap.append(h('div', { class: 'card' }, h('h3', {}, 'Knowledge'),
        h('ul', {}, ...refs.map((r) => h('li', { class: 'ref' }, h('b', {}, `${r.title} `), h('span', { class: 'meta' }, r.id), h('div', {}, r.why))))));
    }

    // Profile-specific fields render generically, so new use cases need no widget changes.
    for (const [key, value] of Object.entries(d)) {
      if (KNOWN_KEYS.has(key) || value === '' || value === null || (Array.isArray(value) && !value.length)) continue;
      wrap.append(h('div', { class: 'card' }, h('h3', {}, label(key)), this.renderValue(value)));
    }

    wrap.append(h('div', { class: `meta ${this.thinking ? 'thinking' : ''}` },
      this.thinking ? 'Updating…' : `Updated ${new Date(this.insight!.generatedAt).toLocaleTimeString()} · ${(this.insight!.latencyMs / 1000).toFixed(1)}s`));
    return wrap;
  }

  private renderValue(value: unknown): Node {
    if (Array.isArray(value)) {
      return h('ul', {}, ...value.map((v) => h('li', {}, typeof v === 'object' && v ? Object.values(v).join(' · ') : String(v))));
    }
    if (value && typeof value === 'object') {
      const dl = h('dl');
      for (const [k, v] of Object.entries(value)) dl.append(h('dt', {}, label(k)), h('dd', {}, String(v)));
      return dl;
    }
    if (typeof value === 'string' && LEVEL_TONE[value] !== undefined) return h('span', { class: `chip ${LEVEL_TONE[value]}` }, value);
    return h('p', {}, String(value));
  }

  private renderTranscript(): Node {
    if (!this.transcript.length && !this.partials.size) return h('div', { class: 'empty' }, 'No speech yet.');
    const list = h('div', { class: 'transcript', 'aria-live': 'polite' });
    for (const u of this.transcript) {
      list.append(h('div', { class: `bubble ${u.role}` }, h('div', { class: 'who' }, u.role === 'CALLER' ? 'CUSTOMER' : 'AGENT'), u.text));
    }
    for (const p of this.partials.values()) {
      list.append(h('div', { class: `bubble ${p.role} partial` }, h('div', { class: 'who' }, p.role === 'CALLER' ? 'CUSTOMER' : 'AGENT'), p.text));
    }
    return list;
  }

  private renderSummary(): Node {
    const wrap = document.createDocumentFragment();
    if (!this.summary) {
      wrap.append(h('div', { class: 'empty' },
        this.status === 'ended' ? 'Writing the post-call summary…' : 'A summary is written automatically when the call ends.'));
      if (this.transcript.length && this.current) {
        const id = this.current.interactionId;
        wrap.append(h('div', { class: 'row', style: 'justify-content:center' },
          h('button', { class: 'btn', onclick: () => this.send({ type: 'summarize', interactionId: id }) }, 'Summarize now')));
      }
      return wrap;
    }
    const s = this.summary;
    if (s.summary) {
      const text = String(s.summary);
      wrap.append(h('div', { class: 'card suggested' }, h('h3', {}, 'Summary'), h('p', {}, text),
        h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => navigator.clipboard.writeText(text).catch(() => {}) }, 'Copy'))));
    }
    for (const [key, value] of Object.entries(s)) {
      if (key === 'summary' || value === '' || (Array.isArray(value) && !value.length)) continue;
      wrap.append(h('div', { class: 'card' }, h('h3', {}, label(key)), this.renderValue(value)));
    }
    return wrap;
  }
}

if (!customElements.get('wxcc-copilot')) customElements.define('wxcc-copilot', WxccCopilot);
