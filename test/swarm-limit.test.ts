// Guards quota and money on the real Pi path: with the swarm cap already reached, nothing starts and no request goes out; a
// worker whose request would pass its task's cap is cut off before the request, its task blocked; after a restart the board
// picks up where it was (a running orchestrator run is not doubled, unhandled items are delivered once).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage, type Context } from '@earendil-works/pi-ai';
import { createAgentSession, ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Children } from '../src/agents.ts';
import { Memory } from '../src/memory.ts';
import { UsageLedger, emptyUsage } from '../src/usage.ts';
import { textContent } from '../src/transcript.ts';
import { readSettings, roleChoice } from '../src/board/settings.ts';
import { Swarm } from '../src/board/swarm.ts';
import { boardDirectory } from '../src/board/board.ts';

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), 'optchat-agent-'));
const until = async (what: string, condition: () => boolean, ms = 20000) => {
  const deadline = Date.now() + ms;
  while (!condition()) { if (Date.now() > deadline) throw new Error(`Timed out: ${what}`); await new Promise(r => setTimeout(r, 20)); }
};
const model = { id: 'child', name: 'child', reasoning: false, input: ['text' as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 };

const TEST_MODEL = { model: 'optchat-test/child', thinking: 'off' };

async function setup(settings: object, costPerRequest = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-limit-')), profile = join(dir, 'profile');
  mkdirSync(boardDirectory(profile), { recursive: true });
  writeFileSync(join(boardDirectory(profile), 'settings.json'), JSON.stringify({ minFreeGb: 0, cloneRoot: dir, worker: TEST_MODEL, reviewer: TEST_MODEL, ...settings }));
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  const requests: string[] = [];
  runtime.registerProvider('optchat-test', { baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions', models: [model],
    streamSimple: (m, context: Context) => {
      const first = textContent(context.messages.find(x => x.role === 'user')?.content), stream = createAssistantMessageEventStream();
      const role = first.includes('swarm orchestrator') ? 'relay' : first.includes('You review') ? 'reviewer' : 'worker';
      requests.push(role);
      const done = context.messages.at(-1)?.role === 'toolResult';
      const content: AssistantMessage['content'] = done ? [{ type: 'text', text: 'Done.' }]
        : role === 'relay' ? (/\(ready, t1\)/.test(first) ? [{ type: 'toolCall', id: 'r1', name: 'board', arguments: { action: 'start', task: 't1', brief: 'Do it' } }] : [{ type: 'text', text: 'ok' }])
        : role === 'worker' ? [{ type: 'toolCall', id: 'w1', name: 'bash', arguments: { command: 'echo working' } }] : [{ type: 'text', text: 'hm' }];
      const usage = emptyUsage(); usage.input = 100; usage.totalTokens = 100; usage.cost.input = usage.cost.total = role === 'worker' ? costPerRequest : 0;
      const message: AssistantMessage = { role: 'assistant', content, api: m.api, model: m.id, provider: m.provider, timestamp: Date.now(), usage, stopReason: content.some(c => c.type === 'toolCall') ? 'toolUse' : 'stop' };
      queueMicrotask(() => { stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message }); stream.end(); });
      return stream;
    } });
  const memory = new Memory(profile, async input => input.source.slice(0, 100), () => {});
  memory.append('user', 'Owner: go');
  const usage = new UsageLedger(profile), lead: string[] = [], warnings: string[] = [];
  let swarm!: Swarm;
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'off' }), () => '', async text => { lead.push(text); }, w => warnings.push(w),
    profile, { usage, settings: () => ({ subagentLevels: 1, maxAgents: 8 }), createSession: options => createAgentSession({ ...options, modelRuntime: options?.modelRuntime ?? runtime }),
      board: { tools: (b, id, cwd) => swarm.hooks.tools(b, id, cwd), report: (i, t) => swarm.hooks.report(i, t), message: (i, t) => swarm.hooks.message(i, t), runtime: (b, id) => swarm.hooks.runtime(b, id) } });
  swarm = new Swarm({ profileDirectory: profile, children: () => children, lead: async text => { lead.push(text); }, userSaid: () => true,
    compress: async input => input.source.slice(0, 100), cwd: () => dir, relayModel: () => ({}), warn: w => warnings.push(w), usage: () => usage.entries, runtime: async () => runtime });
  const board = swarm.open();
  board.do('lead', { type: 'authorize', id: 'a1', words: 'go', scope: 's', operations: ['research'], policy: 'v1' });
  return { swarm, children, memory, board, requests, lead, warnings, usage };
}

test('with the swarm cap reached nothing starts and no request goes out; the owner hears once', async () => {
  const { swarm, children, memory, board, requests } = await setup({ capUsd: 0 });
  board.do('lead', { type: 'create', task: { id: 't1', auth: 'a1', title: 'one', goal: 'g' } });
  swarm.kick();
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual(requests, []);
  swarm.watchdog().tick(); swarm.watchdog().tick();
  assert.equal([...board.state.todos.values()].filter(t => /spend_cap/.test(t.text)).length, 1);
  assert.equal(swarm.view().spend?.usd, 0);
  await children.close(); await swarm.close(); await memory.close();
});

test('a worker that reaches its task cap is stopped before its next request, and its task is blocked', async () => {
  const { swarm, children, memory, board, requests } = await setup({}, 2);
  board.do('lead', { type: 'create', task: { id: 't1', auth: 'a1', title: 'one', goal: 'g', capUsd: 1 } });
  swarm.kick();
  await until('t1 blocked', () => board.state.tasks.get('t1')?.state === 'blocked');
  await until('runs settle', () => !children.active);
  assert.equal(requests.filter(r => r === 'worker').length, 1, 'the request after the cap never went out');
  assert.equal(board.state.tasks.get('t1')!.blocked?.reason, 'spend_cap');
  assert.equal(swarm.view().tasks.find(t => t.id === 't1')?.cost?.usd, 2, 'the spend that tripped the cap is on the board');
  await children.close(); await swarm.close(); await memory.close();
});

test('a present worker/reviewer settings object with a missing model or thinking is refused at the read, before any claim or spawn', () => {
  const board = join(mkdtempSync(join(tmpdir(), 'swarm-bad-')), 'board');
  mkdirSync(board, { recursive: true });
  for (const bad of [{ worker: {} }, { reviewer: { thinking: 'medium' } }, { worker: { model: 'a/b' } }, { worker: { model: 'noprovider', thinking: 'low' } }, { reviewer: { model: 'a/b', thinking: 'loud' } }]) {
    writeFileSync(join(board, 'settings.json'), JSON.stringify(bad));
    assert.throws(() => readSettings(board), /worker|reviewer/, JSON.stringify(bad));
    assert.throws(() => roleChoice(board, 'worker', {}), /worker|reviewer/);
  }
});

test('workers and pending reviewers are spawned with the role default: unset -> Sonnet medium, settings, explicit overrides (captured args, no model call)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-spawn-')), profile = join(dir, 'profile'), settings = join(boardDirectory(profile), 'settings.json');
  mkdirSync(boardDirectory(profile), { recursive: true });
  const spawned: any[] = [];
  const children = { spawnBound: async (input: any) => { spawned.push(input); return `run${spawned.length}`; }, history: { records: new Map() }, working: [], close: async () => {} } as unknown as Children;
  const swarm = new Swarm({ profileDirectory: profile, children: () => children, lead: async () => {}, userSaid: () => true, compress: async s => s.source, cwd: () => dir, relayModel: () => ({}), warn: () => {} });
  const board = swarm.open();
  board.do('lead', { type: 'authorize', id: 'a1', words: 'go', scope: 's', operations: ['research'], policy: 'v1' });
  const make = (id: string, extra: object = {}) => board.do('lead', { type: 'create', task: { id, auth: 'a1', title: id, goal: 'g', ...extra } });
  const submitted = async (id: string) => {
    const t = board.state.tasks.get(id)!, n = t.attempts.length;
    board.do(`worker:${id}#${n}` as any, { type: 'submit', task: id, attempt: n, evidence: { kind: 'no_change', reason: 'x' } });
    const d = [...board.state.deliveries.values()].find(x => x.to === `reviewer:${id}` && !board.state.acked.has(x.id))!;
    await (swarm as any).startReviewer(d);
  };
  const sonnet = { model: 'anthropic/claude-sonnet-5-5', thinking: 'medium' };
  const pick = (s: any) => ({ model: s.model, thinking: s.thinking });
  make('t1'); make('t2', { worker: { model: 'x/w', thinking: 'high' }, reviewer: { model: 'x/r', thinking: 'low' } });
  await swarm.startWorker('t1', 'b', {}); await submitted('t1');
  assert.deepEqual([pick(spawned[0]), pick(spawned[1])], [sonnet, sonnet], 'unset settings: Sonnet medium for worker and pending reviewer');
  await swarm.startWorker('t2', 'b', {}); await submitted('t2');
  assert.deepEqual([pick(spawned[2]), pick(spawned[3])], [{ model: 'x/w', thinking: 'high' }, { model: 'x/r', thinking: 'low' }], 'task overrides');
  writeFileSync(settings, JSON.stringify({ worker: { model: 'opencode-go/w', thinking: 'low' }, reviewer: { model: 'opencode-go/r', thinking: 'high' } }));
  make('t3'); await swarm.startWorker('t3', 'b', {}); await submitted('t3');
  assert.deepEqual([pick(spawned[4]), pick(spawned[5])], [{ model: 'opencode-go/w', thinking: 'low' }, { model: 'opencode-go/r', thinking: 'high' }], 'valid settings');
  make('t4'); await swarm.startWorker('t4', 'b', { model: 'y/z', thinking: 'max' });
  assert.deepEqual(pick(spawned[6]), { model: 'y/z', thinking: 'max' }, 'start-time override');
  writeFileSync(settings, JSON.stringify({ worker: {} })); make('t5');
  await assert.rejects(async () => swarm.startWorker('t5', 'b', {}), /worker/);
  assert.equal(spawned.length, 7, 'refused before spawn');
  assert.equal(board.state.tasks.get('t5')!.attempts.length, 0, 'refused before claim');
  await swarm.close();
});

test('a task with no model gets the settings default (Sonnet when unset), never the profile subagent model; explicit choices win', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-role-')), board = boardDirectory(dir);
  mkdirSync(board, { recursive: true });
  assert.deepEqual(roleChoice(board, 'worker', {}, {}), { model: 'anthropic/claude-sonnet-5-5', thinking: 'medium' }, 'no settings file');
  assert.deepEqual(roleChoice(board, 'reviewer', undefined, {}), { model: 'anthropic/claude-sonnet-5-5', thinking: 'medium' });
  writeFileSync(join(board, 'settings.json'), JSON.stringify({ worker: { model: 'opencode-go/x', thinking: 'low' } }));
  assert.deepEqual(roleChoice(board, 'worker', {}, {}), { model: 'opencode-go/x', thinking: 'low' }, 'configured worker default');
  assert.equal(roleChoice(board, 'reviewer', {}).model, 'anthropic/claude-sonnet-5-5', 'reviewer unaffected by worker key');
  // Guards quota: a task pinned to a free worker must not run on the orchestrator's paid pick.
  assert.deepEqual(roleChoice(board, 'worker', { model: 'opencode/tinsel-alpha-free', thinking: 'max' }, { model: 'anthropic/claude-sonnet-5-5' }), { model: 'opencode/tinsel-alpha-free', thinking: 'max' }, 'task pin beats start choice and settings');
  assert.deepEqual(roleChoice(board, 'reviewer', { model: 'anthropic/claude-opus-5', thinking: 'high' }), { model: 'anthropic/claude-opus-5', thinking: 'high' }, 'task reviewer override');
  assert.deepEqual(roleChoice(board, 'worker', { thinking: 'high' }), { model: 'opencode-go/x', thinking: 'high' }, 'thinking alone keeps the default model');
});
