// Minimal OpenAI Responses API client for strict structured output.

import type { JsonSchema } from './types.js';

export interface StructuredRequest {
  model: string;
  instructions: string;
  input: string;
  schemaName: string;
  schema: JsonSchema;
  reasoningEffort?: string;
  timeoutMs?: number;
}

export class OpenAIClient {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
  ) {}

  async structured<T = Record<string, unknown>>(req: StructuredRequest): Promise<T> {
    const body: Record<string, unknown> = {
      model: req.model,
      instructions: req.instructions,
      input: [{ role: 'user', content: req.input }],
      text: { format: { type: 'json_schema', name: req.schemaName, schema: req.schema, strict: true } },
      store: false,
    };
    if (req.reasoningEffort && req.reasoningEffort !== 'none') body.reasoning = { effort: req.reasoningEffort };

    const res = await fetch(`${this.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(req.timeoutMs ?? 20_000),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 500);
      throw new Error(`OpenAI Responses API ${res.status}: ${detail}`);
    }
    const json = (await res.json()) as {
      output_text?: string;
      output?: Array<{ type: string; content?: Array<{ type: string; text?: string; refusal?: string }> }>;
    };
    const text =
      json.output_text ??
      json.output
        ?.filter((o) => o.type === 'message')
        .flatMap((o) => o.content ?? [])
        .find((c) => c.type === 'output_text')?.text;
    if (!text) {
      const refusal = json.output?.flatMap((o) => o.content ?? []).find((c) => c.type === 'refusal')?.refusal;
      throw new Error(refusal ? `Model refused: ${refusal}` : 'OpenAI response had no output text');
    }
    return JSON.parse(text) as T;
  }
}
