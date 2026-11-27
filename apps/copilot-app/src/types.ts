// Shared contracts for the copilot app.

export type Role = 'CALLER' | 'AGENT';

/** Events from the media receiver. Keep in sync with apps/media-receiver/src/copilot-link.ts. */
export type IngestEvent =
  | {
      type: 'transcript';
      conversationId: string;
      orgId: string;
      role: Role;
      roleId: string;
      itemId: string;
      text: string;
      final: boolean;
      receivedAt: number;
      audioTimestamp?: number;
    }
  | { type: 'leg_started'; conversationId: string; orgId: string; role: Role; roleId: string; at: number }
  | { type: 'leg_closed'; conversationId: string; orgId: string; role: Role; roleId: string; at: number };

export interface Utterance {
  id: string;
  role: Role;
  text: string;
  at: number;
}

export type JsonSchema = Record<string, unknown>;

/** A Use Case Profile: everything that makes the copilot behave differently per queue or line of business. */
export interface UseCaseProfile {
  id: string;
  name: string;
  description?: string;
  /** How the profile is chosen. A CAD variable value (copilotProfile) always wins over queue matching. */
  match?: { queueIds?: string[]; queueNames?: string[]; default?: boolean };
  /** Which finished utterances trigger a fresh analysis. */
  triggerOn: Role[];
  /** Domain instructions for the live analysis. */
  instructions: string;
  /** JSON Schema (OpenAI strict structured output) for each live insight. */
  insightSchema: JsonSchema;
  /** Extra instructions for the post-call summary. */
  summaryInstructions?: string;
  /** Optional JSON Schema override for the post-call summary. */
  summarySchema?: JsonSchema;
  /** Short reference snippets the model may cite (a simple stand-in for RAG in the MVP). */
  knowledge?: Array<{ id: string; title: string; content: string }>;
}

/** Messages the widget sends. */
export type WidgetRequest =
  | { type: 'auth'; token: string }
  | { type: 'subscribe'; interactionId: string; queueId?: string; queueName?: string; profileId?: string }
  | { type: 'unsubscribe'; interactionId: string }
  | { type: 'summarize'; interactionId: string };

/** Messages the server sends to the widget. */
export type WidgetEvent =
  | { type: 'ready'; agent: { name: string } }
  | { type: 'error'; message: string; interactionId?: string }
  | {
      type: 'snapshot';
      interactionId: string;
      profile: { id: string; name: string };
      status: ConversationStatus;
      transcript: Utterance[];
      insight?: InsightEnvelope;
      summary?: Record<string, unknown>;
    }
  | { type: 'status'; interactionId: string; status: ConversationStatus }
  | { type: 'utterance'; interactionId: string; utterance: Utterance }
  | { type: 'partial'; interactionId: string; role: Role; itemId: string; text: string }
  | { type: 'insight'; interactionId: string; insight: InsightEnvelope }
  | { type: 'summary'; interactionId: string; summary: Record<string, unknown> }
  | { type: 'thinking'; interactionId: string; thinking: boolean };

export type ConversationStatus = 'waiting' | 'live' | 'ended';

export interface InsightEnvelope {
  data: Record<string, unknown>;
  generatedAt: number;
  latencyMs: number;
  basedOnUtterances: number;
}
