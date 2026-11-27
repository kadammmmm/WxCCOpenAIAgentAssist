// Live conversation state, transcript assembly, and the event-driven insight engine.
//
// Insights run when a profile-selected speaker finishes an utterance, debounced, with at most
// one request in flight per conversation (newer utterances coalesce into one follow-up run).

import type { OpenAIClient } from './openai.js';
import type { ProfileRegistry } from './profiles.js';
import type {
  ConversationStatus,
  IngestEvent,
  InsightEnvelope,
  JsonSchema,
  Role,
  UseCaseProfile,
  Utterance,
  WidgetEvent,
} from './types.js';

export interface Subscriber {
  send(event: WidgetEvent): void;
}

interface Conversation {
  id: string;
  orgId?: string;
  status: ConversationStatus;
  profile?: UseCaseProfile;
  transcript: Utterance[];
  partials: Map<string, { role: Role; text: string }>;
  openLegs: Set<string>;
  hadLegs: boolean;
  insight?: InsightEnvelope;
  summary?: Record<string, unknown>;
  subscribers: Set<Subscriber>;
  insightTimer?: NodeJS.Timeout;
  insightRunning: boolean;
  insightDirty: boolean;
  endTimer?: NodeJS.Timeout;
  summarizing: boolean;
  lastActivity: number;
}

const BASE_INSTRUCTIONS = `You are a real-time copilot for a contact center agent who is on a live phone call.
- Speaker labels (CALLER, AGENT) come from the phone system and are reliable.
- Text comes from live speech recognition and can contain recognition errors. Read through them.
- Base everything on the transcript and the provided knowledge. Never invent account details, order data, prices or policy.
- If something needs to be looked up, say what to check rather than guessing the answer.
- You only recommend. The agent decides and acts. Never claim an action was taken.
- Suggested responses must be short, natural and easy to say out loud (one to three sentences).
- If the conversation has just started and there is not enough information, say so in the relevant fields.`;

const DEFAULT_SUMMARY_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'customerIntent', 'resolution', 'followUps', 'suggestedWrapUpCode', 'customerSentiment'],
  properties: {
    summary: { type: 'string', description: 'Three to five sentence summary of the call for the CRM record.' },
    customerIntent: { type: 'string' },
    resolution: { type: 'string', enum: ['resolved', 'unresolved', 'escalated', 'follow_up_required'] },
    followUps: { type: 'array', items: { type: 'string' } },
    suggestedWrapUpCode: { type: 'string' },
    customerSentiment: { type: 'string', enum: ['positive', 'neutral', 'negative'] },
  },
};

const MAX_TRANSCRIPT_CHARS = 16_000;
const DEBOUNCE_MS = 600;
const END_GRACE_MS = 8_000;
const RETAIN_MS = 2 * 60 * 60 * 1000;

export class ConversationHub {
  private readonly conversations = new Map<string, Conversation>();

  constructor(
    private readonly profiles: ProfileRegistry,
    private readonly openai: OpenAIClient | undefined,
    private readonly models: { insight: string; summary: string; reasoningEffort?: string },
    private readonly log: (event: Record<string, unknown>) => void,
  ) {
    setInterval(() => this.collectGarbage(), 10 * 60 * 1000).unref();
  }

  // ---------- Ingest side (from the media receiver) ----------

  ingest(event: IngestEvent): void {
    const conv = this.getOrCreate(event.conversationId);
    conv.lastActivity = Date.now();
    conv.orgId ??= event.orgId;
    const legId = `${event.role}|${event.roleId}`;

    switch (event.type) {
      case 'leg_started':
        conv.openLegs.add(legId);
        conv.hadLegs = true;
        clearTimeout(conv.endTimer);
        this.setStatus(conv, 'live');
        break;

      case 'leg_closed':
        conv.openLegs.delete(legId);
        if (conv.openLegs.size === 0) {
          // Grace period: a transfer or stream re-establishment opens new legs quickly.
          clearTimeout(conv.endTimer);
          conv.endTimer = setTimeout(() => this.endConversation(conv), END_GRACE_MS);
          conv.endTimer.unref();
        }
        break;

      case 'transcript': {
        if (conv.status === 'waiting') this.setStatus(conv, 'live');
        if (!event.final) {
          const partial = conv.partials.get(event.itemId) ?? { role: event.role, text: '' };
          partial.text += event.text;
          conv.partials.set(event.itemId, partial);
          this.broadcast(conv, { type: 'partial', interactionId: conv.id, role: event.role, itemId: event.itemId, text: partial.text });
          break;
        }
        conv.partials.delete(event.itemId);
        const utterance: Utterance = { id: event.itemId, role: event.role, text: event.text, at: event.receivedAt };
        conv.transcript.push(utterance);
        this.broadcast(conv, { type: 'utterance', interactionId: conv.id, utterance });
        if (conv.profile?.triggerOn.includes(event.role)) this.scheduleInsight(conv);
        break;
      }
    }
  }

  // ---------- Widget side ----------

  subscribe(
    interactionId: string,
    subscriber: Subscriber,
    hint: { profileId?: string; queueId?: string; queueName?: string },
    agentOrgId: string | undefined,
  ): void {
    const conv = this.getOrCreate(interactionId);
    if (conv.orgId && agentOrgId && conv.orgId.toLowerCase() !== agentOrgId.toLowerCase()) {
      subscriber.send({ type: 'error', interactionId, message: 'This interaction belongs to a different organization.' });
      return;
    }
    conv.profile ??= this.profiles.select(hint);
    conv.subscribers.add(subscriber);
    conv.lastActivity = Date.now();
    subscriber.send({
      type: 'snapshot',
      interactionId,
      profile: { id: conv.profile.id, name: conv.profile.name },
      status: conv.status,
      transcript: conv.transcript,
      insight: conv.insight,
      summary: conv.summary,
    });
    // The agent may open the widget after the call has started: analyze what we already have.
    if (!conv.insight && conv.transcript.some((u) => conv.profile!.triggerOn.includes(u.role))) this.scheduleInsight(conv);
    this.log({ event: 'widget_subscribed', interaction_id: interactionId, profile: conv.profile.id });
  }

  unsubscribe(interactionId: string, subscriber: Subscriber): void {
    this.conversations.get(interactionId)?.subscribers.delete(subscriber);
  }

  unsubscribeAll(subscriber: Subscriber): void {
    for (const conv of this.conversations.values()) conv.subscribers.delete(subscriber);
  }

  requestSummary(interactionId: string): void {
    const conv = this.conversations.get(interactionId);
    if (conv) void this.summarize(conv);
  }

  stats() {
    return { conversations: this.conversations.size, live: [...this.conversations.values()].filter((c) => c.status === 'live').length };
  }

  // ---------- Internals ----------

  private getOrCreate(id: string): Conversation {
    let conv = this.conversations.get(id);
    if (!conv) {
      conv = {
        id,
        status: 'waiting',
        transcript: [],
        partials: new Map(),
        openLegs: new Set(),
        hadLegs: false,
        subscribers: new Set(),
        insightRunning: false,
        insightDirty: false,
        summarizing: false,
        lastActivity: Date.now(),
      };
      this.conversations.set(id, conv);
    }
    return conv;
  }

  private setStatus(conv: Conversation, status: ConversationStatus): void {
    if (conv.status === status) return;
    conv.status = status;
    this.broadcast(conv, { type: 'status', interactionId: conv.id, status });
  }

  private broadcast(conv: Conversation, event: WidgetEvent): void {
    for (const sub of conv.subscribers) sub.send(event);
  }

  private endConversation(conv: Conversation): void {
    if (conv.openLegs.size > 0) return;
    this.setStatus(conv, 'ended');
    void this.summarize(conv);
  }

  private scheduleInsight(conv: Conversation): void {
    if (!this.openai || conv.status === 'ended') return;
    if (conv.insightRunning) {
      conv.insightDirty = true;
      return;
    }
    clearTimeout(conv.insightTimer);
    conv.insightTimer = setTimeout(() => void this.runInsight(conv), DEBOUNCE_MS);
    conv.insightTimer.unref();
  }

  private async runInsight(conv: Conversation): Promise<void> {
    const profile = conv.profile;
    if (!this.openai || !profile) return;
    conv.insightRunning = true;
    conv.insightDirty = false;
    this.broadcast(conv, { type: 'thinking', interactionId: conv.id, thinking: true });
    const started = Date.now();
    const basedOn = conv.transcript.length;
    try {
      const data = await this.openai.structured({
        model: this.models.insight,
        reasoningEffort: this.models.reasoningEffort,
        instructions: `${BASE_INSTRUCTIONS}\n\n## Use case: ${profile.name}\n${profile.instructions}`,
        input: this.buildInput(conv, profile),
        schemaName: 'live_insight',
        schema: profile.insightSchema,
      });
      conv.insight = { data, generatedAt: Date.now(), latencyMs: Date.now() - started, basedOnUtterances: basedOn };
      this.broadcast(conv, { type: 'insight', interactionId: conv.id, insight: conv.insight });
      this.log({ event: 'insight_generated', interaction_id: conv.id, profile: profile.id, latency_ms: conv.insight.latencyMs });
    } catch (error) {
      this.log({ event: 'insight_failed', interaction_id: conv.id, message: (error as Error).message });
      this.broadcast(conv, { type: 'error', interactionId: conv.id, message: 'Live analysis failed. It will retry on the next utterance.' });
    } finally {
      conv.insightRunning = false;
      this.broadcast(conv, { type: 'thinking', interactionId: conv.id, thinking: false });
      if (conv.insightDirty) this.scheduleInsight(conv);
    }
  }

  private async summarize(conv: Conversation): Promise<void> {
    if (!this.openai || conv.summarizing || conv.transcript.length === 0) return;
    const profile = conv.profile ?? this.profiles.select({});
    conv.summarizing = true;
    try {
      const summary = await this.openai.structured({
        model: this.models.summary,
        reasoningEffort: this.models.reasoningEffort,
        instructions:
          `You write accurate post-call summaries for contact center records. Use only what was said. ` +
          `Speaker labels are reliable; the text is speech recognition and may contain errors.\n\n## Use case: ${profile.name}\n` +
          (profile.summaryInstructions ?? ''),
        input: this.buildInput(conv, profile, { includePrevious: false }),
        schemaName: 'post_call_summary',
        schema: profile.summarySchema ?? DEFAULT_SUMMARY_SCHEMA,
        timeoutMs: 45_000,
      });
      conv.summary = summary;
      this.broadcast(conv, { type: 'summary', interactionId: conv.id, summary });
      this.log({ event: 'summary_generated', interaction_id: conv.id, profile: profile.id });
    } catch (error) {
      this.log({ event: 'summary_failed', interaction_id: conv.id, message: (error as Error).message });
      this.broadcast(conv, { type: 'error', interactionId: conv.id, message: 'Post-call summary failed.' });
    } finally {
      conv.summarizing = false;
    }
  }

  private buildInput(conv: Conversation, profile: UseCaseProfile, opts: { includePrevious?: boolean } = {}): string {
    const parts: string[] = [];
    if (profile.knowledge?.length) {
      parts.push(
        '## Knowledge (cite by id when relevant)\n' +
          profile.knowledge.map((k) => `[${k.id}] ${k.title}\n${k.content}`).join('\n\n'),
      );
    }
    if (opts.includePrevious !== false && conv.insight) {
      parts.push(`## Your previous analysis (update it, do not repeat stale advice)\n${JSON.stringify(conv.insight.data)}`);
    }
    // Keep the most recent part of long calls within budget.
    const lines: string[] = [];
    let size = 0;
    for (let i = conv.transcript.length - 1; i >= 0; i--) {
      const u = conv.transcript[i]!;
      const line = `${u.role}: ${u.text}`;
      if (size + line.length > MAX_TRANSCRIPT_CHARS) {
        lines.push('[earlier conversation omitted]');
        break;
      }
      lines.push(line);
      size += line.length;
    }
    parts.push(`## Transcript (oldest first; the last line is the most recent)\n${lines.reverse().join('\n')}`);
    return parts.join('\n\n');
  }

  private collectGarbage(): void {
    const cutoff = Date.now() - RETAIN_MS;
    for (const [id, conv] of this.conversations) {
      if (conv.lastActivity < cutoff && conv.subscribers.size === 0) this.conversations.delete(id);
    }
  }
}
