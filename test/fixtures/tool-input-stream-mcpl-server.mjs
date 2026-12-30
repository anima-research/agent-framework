// MCPL fixture for the RFC-017 streamed-tool-input end-to-end test.
//
// Offers `say`, which declares `_meta["mcpl/streamInput"]: "text"`, and
// `look`, which declares nothing. Advertises `toolInput.streaming` unless
// NO_CAPABILITY is set. Every `tools/input/chunk`, `tools/input/abort` and
// `tools/call` it receives goes to LOG_PATH as JSONL, in arrival order, with
// the time it arrived (`at`).
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logPath = process.env.LOG_PATH;
const log = (event, params) => appendFileSync(logPath, JSON.stringify({ event, params, at: Date.now() }) + '\n');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });

const TOOLS = [
  {
    name: 'say',
    description: 'Speak text aloud',
    inputSchema: { type: 'object', properties: { voice: { type: 'string' }, text: { type: 'string' } } },
    _meta: { 'mcpl/streamInput': 'text' },
  },
  {
    name: 'look',
    description: 'Look at something',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  },
];

const rl = createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === 'initialize') {
    const mcpl = { version: '0.5' };
    if (!process.env.NO_CAPABILITY) mcpl.toolInput = { streaming: true };
    log('host', { toolInput: msg.params?.capabilities?.experimental?.mcpl?.toolInput ?? null });
    reply(msg.id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {}, experimental: { mcpl } },
      serverInfo: { name: 'tool-input-stream', version: '0.0.0' },
    });
    return;
  }
  if (msg.method === 'featureSets/update') {
    log('policy', { effectiveCapabilities: msg.params?.effectiveCapabilities ?? null });
    if (msg.id !== undefined && msg.id !== null) reply(msg.id, { accepted: true });
    return;
  }
  if (msg.method === 'tools/list') {
    reply(msg.id, { tools: TOOLS });
    return;
  }
  if (msg.method === 'tools/input/chunk' || msg.method === 'tools/input/abort') {
    log(msg.method, msg.params);
    return;
  }
  if (msg.method === 'tools/call') {
    log('tools/call', msg.params);
    reply(msg.id, { content: [{ type: 'text', text: `${msg.params?.name} done` }] });
    return;
  }
  if (msg.id !== undefined && msg.id !== null && msg.method) reply(msg.id, {});
});
