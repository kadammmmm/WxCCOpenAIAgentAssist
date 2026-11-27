// Mock OpenAI for local end-to-end tests: Realtime transcription (WebSocket) and Responses (HTTP).
// Emits a scripted conversation so the copilot pipeline can be exercised without an API key.

import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

const SCRIPT = {
  CALLER: [
    "Hi, I've been waiting three weeks for my replacement and it still hasn't shown up.",
    'This is the second time I have called about it. I want to talk to a supervisor.',
  ],
  AGENT: ["I'm really sorry about that. Let me pull up your order and check the replacement status."],
};

// Estimate tone frequency of mu-law audio at 8 kHz from zero crossings.
function toneHz(buf) {
  let crossings = 0;
  let prevNeg = null;
  for (const byte of buf) {
    const neg = (~byte & 0x80) !== 0; // mu-law sign bit (inverted)
    if (prevNeg !== null && neg !== prevNeg) crossings++;
    prevNeg = neg;
  }
  return (crossings / 2) / (buf.length / 8000);
}

export function startMockOpenAI(port = 0) {
  const stats = { sessions: [], audioBytes: { CALLER: 0, AGENT: 0 }, responses: [] };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url !== '/v1/responses') return res.writeHead(404).end();
    const parsed = JSON.parse(body);
    stats.responses.push({ name: parsed.text.format.name, model: parsed.model, input: parsed.input[0].content });
    const output = parsed.text.format.name === 'post_call_summary'
      ? { summary: 'Caller reported a replacement order not received after three weeks and asked for a supervisor. Agent apologized and checked the replacement status.', customerIntent: 'replacement_status', resolution: 'escalated', followUps: ['Open a carrier trace', 'Supervisor callback within 4 business hours'], suggestedWrapUpCode: 'Replacement - Escalated', customerSentiment: 'negative' }
      : { customerNeed: 'Caller wants their replacement, which is three weeks late, and is asking for a supervisor.', intent: 'replacement_status', sentiment: 'frustrated', escalationRisk: 'high', suggestedResponse: 'I completely understand. I can upgrade your replacement to express shipping at no cost and open a trace with the carrier right now.', nextBestAction: 'Check the replacement shipment date; if over 10 business days, offer free express and open a carrier trace (KB-101).', missingInformation: ['Order number', 'Shipping address confirmation'], knowledgeRefs: [{ id: 'KB-101', title: 'Replacement and shipping policy', why: 'Allows free express upgrade after 10 business days.' }, { id: 'KB-102', title: 'Supervisor escalation', why: 'Caller asked for a supervisor; offer a 4-hour callback.' }], alerts: ['Supervisor requested'] };
    await new Promise((r) => setTimeout(r, 300));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(output) }] }] }));
  });

  const wss = new WebSocketServer({ server, path: '/v1/realtime' });
  wss.on('connection', (ws, req) => {
    const session = { auth: req.headers.authorization, format: null, role: null, sent: 0 };
    stats.sessions.push(session);
    let bytes = 0;
    let item = 0;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'session.update') session.format = msg.session.audio.input.format.type;
      if (msg.type !== 'input_audio_buffer.append') return;
      const audio = Buffer.from(msg.audio, 'base64');
      const len = audio.length;
      bytes += len;
      // The simulator sends a 440 Hz tone for the caller and 660 Hz for the agent.
      session.role ??= toneHz(audio) < 550 ? 'CALLER' : 'AGENT';
      stats.audioBytes[session.role] += len;
      const lines = SCRIPT[session.role];
      // One utterance per ~1.5 s of mu-law audio (12 000 bytes).
      while (session.sent < lines.length && bytes >= (session.sent + 1) * 12000) {
        const text = lines[session.sent++];
        const id = `item_${session.role}_${++item}`;
        const words = text.split(' ');
        const half = Math.ceil(words.length / 2);
        ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', item_id: id, delta: words.slice(0, half).join(' ') + ' ' }));
        ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', item_id: id, delta: words.slice(half).join(' ') }));
        ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript: text }));
      }
    });
  });

  return new Promise((resolve) => server.listen(port, () => resolve({ port: server.address().port, stats, close: () => { wss.close(); server.close(); } })));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { port } = await startMockOpenAI(Number(process.env.PORT ?? 9300));
  console.log(`mock OpenAI on http://localhost:${port}`);
}
