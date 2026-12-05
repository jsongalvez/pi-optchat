import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage, type Context } from '@earendil-works/pi-ai';
import { createAgentSession, ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Children } from '../src/agents.ts';
import { Memory } from '../src/memory.ts';
import { leadPack, leadToolCall, PACK_MARK, parseRunFile, shapesHash, ShellGate, unconfirmed } from '../src/pathfinder.ts';
import { emptyUsage } from '../src/usage.ts';
import { textContent } from '../src/transcript.ts';
import { removeDir } from './support.ts';

// Protects quota: a field-map scout (Pathfinder step 4) spent on shapes nobody confirmed is travel on a guess (skills-verdict.md,
// CATCH-078). The spawn boundary refuses it; a confirmed one gets the pinned procedure once per call, after a resume too; other
// jobs, blind ones included, are untouched.
const agentDir = mkdtempSync(join(tmpdir(), 'optchat-agent-pathfinder-'));
process.env.PI_CODING_AGENT_DIR = agentDir;
const PACK_BODY = 'FIELD-MAP-BODY map the fields that already have this shape';
mkdirSync(join(agentDir, 'skills', 'field-map'), { recursive: true });
const SKILL = join(agentDir, 'skills', 'field-map', 'SKILL.md');
writeFileSync(SKILL, `---\nname: field-map\ndescription: Use at pathfinder step 4.\n---\n\n# Field map\n\n${PACK_BODY}\n`);

async function until(condition: () => boolean) {
  const deadline = Date.now() + 10000;
  while (!condition()) { if (Date.now() > deadline) throw new Error('Timed out'); await new Promise(r => setTimeout(r, 10)); }
}
const model = { id: 'child', name: 'child', reasoning: false, input: ['text' as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 };
const count = (text: string, marker: string) => text.split(marker).length - 1;
type Request = { task: string; payload: string };

// pinnedSkills unset: the setting's default (off), as a profile that never touched it has.
async function setup(dir: string, skills: () => { name: string; filePath: string }[], leadCall?: { name: string; arguments: Record<string, string> }, pinnedSkills?: boolean) {
  const requests: Request[] = [];
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions', models: [model],
    streamSimple: (m, context: Context) => {
      const user = context.messages.filter(x => x.role === 'user').map(x => textContent(x.content)).find(t => t.includes('Your task:') || !t.startsWith(PACK_MARK)) ?? '';
      const task = user.split('Your task:\n').at(-1) ?? '';
      requests.push({ task, payload: JSON.stringify(context) });
      // The lead case: its first answer writes the run file's Fields section through a real tool (write or bash).
      const call = leadCall && task.startsWith('lead') && !context.messages.some(x => x.role === 'toolResult');
      const message: AssistantMessage = { role: 'assistant', content: call ? [{ type: 'toolCall', id: 'w1', ...leadCall }] : [{ type: 'text', text: 'done' }],
        api: m.api, model: m.id, provider: m.provider, stopReason: call ? 'toolUse' : 'stop', timestamp: Date.now(), usage: emptyUsage() };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: call ? 'toolUse' : 'stop', message }); stream.end(); });
      return stream;
    },
  });
  const memory = new Memory(join(dir, 'profile'), async input => input.source.slice(0, 100), () => {});
  const make = () => new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'off' }), () => 'RULES', async () => {}, () => {},
    join(dir, 'profile'), { skills, settings: () => ({ subagentLevels: 2, maxAgents: 8, ...(pinnedSkills === undefined ? {} : { pinnedSkills }) }), createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
  return { requests, make };
}

const SHAPES = ['(a) a reader cannot tell which version they are reading, when two drafts circulate.', '(b) a writer cannot see who changed a line, after the fact.'];
const runFile = (dir: string, confirmation?: string, shapes = SHAPES) => {
  const path = join(dir, 'work', 'pathfinder.md');
  mkdirSync(join(dir, 'work'), { recursive: true });
  writeFileSync(path, `# Pathfind\n\nPast runs searched: none.\n\n## Goal\n\ng\n\n## Problem\n\np\n\n## Shapes\n\n${shapes.map(s => `- ${s}`).join('\n')}\n${confirmation ? `\nShape confirmed: ${confirmation}\n` : ''}\nSub-problems: provenance.\n`);
  return path;
};
const scout = (path: string) => `Run file: ${path}. Step 4: run field-map on sub-problem provenance; return the Fields rows.`;
const independentCheck = `Given only this complaint and these shapes, name the best-supported shape.\nComplaint: "which draft is this?"\n${SHAPES.map(s => `- ${s}`).join('\n')}`;

test('Pathfinder gate at the spawn boundary: refuse unconfirmed, stale or packless field-map scouts; a confirmed one gets the pinned procedure once, after a resume too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-pathfinder-'));
  const fieldMap = [{ name: 'field-map', filePath: SKILL }];
  let skills = fieldMap;
  const { requests, make } = await setup(dir, () => skills, undefined, true);
  const children = make(), cwd = join(dir, 'work');
  try {
    // Missing confirmation: the premature dispatch is refused and nothing starts.
    const path = runFile(dir);
    await assert.rejects(children.spawn([{ task: scout(path), cwd }], cwd), /before its shapes are confirmed\. The shapes are not confirmed/);
    assert.equal(children.history.records.size, 0, 'a refused scout starts no run');
    // Unrelated lookups, the independent check itself and a blind job on the same unconfirmed run file go through unchanged.
    const [lookup, check, blind] = await children.spawn([{ task: 'look up the field-map skill version', cwd }, { task: independentCheck, cwd },
      { task: scout(path), cwd, context: 'none' }], cwd);
    await until(() => !children.active);
    for (const id of [lookup, check, blind]) {
      assert.equal(children.history.records.get(id)?.state, 'completed');
      assert.equal(children.history.records.get(id)?.pack, undefined);
    }
    assert.ok(requests.every(r => !r.payload.includes(PACK_BODY)), 'no pack reaches unrelated, check or blind jobs');
    // A confirmation naming a check that never saw these shapes, or a run that is no check, is refused.
    runFile(dir, `check ${lookup}`);
    await assert.rejects(children.spawn([{ task: scout(path), cwd }], cwd), /its verdict is stale/);
    // Confirmed by the finished independent check: but with no field-map procedure loaded, still refused.
    runFile(dir, `check ${check}`);
    skills = [];
    await assert.rejects(children.spawn([{ task: scout(path), cwd }], cwd), /procedure is not loaded/);
    skills = fieldMap;
    const sent = requests.length;
    const [scoutId] = await children.spawn([{ task: scout(path), cwd }], cwd);
    await until(() => !children.active);
    const first = requests.slice(sent).filter(r => r.task === scout(path));
    assert.equal(first.length, 1);
    assert.equal(count(first[0].payload, PACK_BODY), 1, 'the procedure arrives once, before the task');
    assert.ok(first[0].payload.indexOf(PACK_BODY) < first[0].payload.indexOf('Step 4: run field-map'), 'ahead of the brief');
    // Edited at its source after dispatch: the run keeps the copy pinned when it started.
    writeFileSync(SKILL, readFileSync(SKILL, 'utf8').replace(PACK_BODY, 'EDITED-LATER'));
    // Resumed with tell, then after a reload: still exactly one copy per call, never stacked in the transcript.
    await children.tell(scoutId, 'one more field');
    await until(() => !children.active && children.history.records.get(scoutId)?.state === 'completed');
    await children.close();
    const reloaded = make();
    await reloaded.tell(scoutId, 'and another');
    await until(() => !reloaded.active && reloaded.history.records.get(scoutId)?.state === 'completed');
    const all = requests.slice(sent);
    assert.ok(all.length >= 3, 'spawned, resumed, resumed after reload');
    for (const r of all) assert.deepEqual([count(r.payload, PACK_BODY), count(r.payload, 'EDITED-LATER')], [1, 0]);
    assert.ok(!readFileSync(reloaded.history.records.get(scoutId)!.sessionFile!, 'utf8').includes(PACK_BODY), 'never stored in the transcript, so compaction cannot summarize or repeat it');
    // A shape edited after the check makes the confirmation stale: the next scout is refused.
    runFile(dir, `check ${check}`, [SHAPES[0], '(b) a writer cannot undo a line, after the fact.']);
    await assert.rejects(reloaded.spawn([{ task: scout(path), cwd }], cwd), /shapes changed since check/);
    await reloaded.close();
  } finally { writeFileSync(SKILL, readFileSync(SKILL, 'utf8').replace('EDITED-LATER', PACK_BODY)); await children.close(); removeDir(dir); }
});

test("Pathfinder gate on the lead's own advance: a Fields write on unconfirmed shapes is refused by the real write tool", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-pathfinder-lead-'));
  const path = runFile(dir), before = readFileSync(path, 'utf8');
  const { requests, make } = await setup(dir, () => [], { name: 'write', arguments: { path, content: `${before}\n## Fields\n\n| shape | family |\n` } });
  const children = make(), cwd = join(dir, 'work');
  try {
    const [lead] = await children.spawn([{ task: 'lead: continue the pathfind', cwd }], cwd);
    await until(() => !children.active);
    assert.equal(readFileSync(path, 'utf8'), before, 'the Fields section was not written');
    const result = children.retained(lead).find(m => m.role === 'toolResult');
    assert.ok(result && result.role === 'toolResult' && result.isError && /starts the Fields \(field-map\) stage/.test(textContent(result.content)));
    assert.ok(requests.every(r => !r.payload.includes(PACK_BODY)));
  } finally { await children.close(); removeDir(dir); }
});

test("lead side, real session: once the check confirmed the shapes, the Fields write goes through and the lead's next call carries the procedure once", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-pathfinder-lead-ok-'));
  const path = runFile(dir);
  const fields = { path, content: '' };
  const { requests, make } = await setup(dir, () => [], { name: 'write', arguments: fields }, true);
  const children = make(), cwd = join(dir, 'work');
  try {
    const [check] = await children.spawn([{ task: independentCheck, cwd }], cwd);
    await until(() => !children.active);
    runFile(dir, `check ${check}`);
    fields.content = `${readFileSync(path, 'utf8')}\n## Fields\n\n| shape | family |\n`;
    const sent = requests.length;
    await children.spawn([{ task: 'lead: continue the pathfind', cwd }], cwd);
    await until(() => !children.active);
    assert.equal(readFileSync(path, 'utf8'), fields.content, 'the Fields section was written');
    const after = requests.slice(sent);
    assert.equal(after.length, 2, 'the write, then the answer');
    assert.deepEqual(after.map(r => count(r.payload, PACK_BODY)), [0, 1], 'the procedure arrives with the call after the stage opened, once');
  } finally { await children.close(); removeDir(dir); }
});

// Protects quota and the skills pilot's arms: a brief that already copies the skill must not pay for it twice, so the setting turns pinning off while the confirmation gate stays.
test('Pinned stage skills off by default: confirmed scouts and leads get no pinned copy and are not refused for a missing one; unconfirmed scouts are still refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-pathfinder-off-'));
  const path = runFile(dir);
  const fields = { path, content: '' };
  let skills = [{ name: 'field-map', filePath: SKILL }];
  const { requests, make } = await setup(dir, () => skills, { name: 'write', arguments: fields });
  const children = make(), cwd = join(dir, 'work');
  try {
    await assert.rejects(children.spawn([{ task: scout(path), cwd }], cwd), /before its shapes are confirmed/);
    const [check] = await children.spawn([{ task: independentCheck, cwd }], cwd);
    await until(() => !children.active);
    runFile(dir, `check ${check}`);
    fields.content = `${readFileSync(path, 'utf8')}\n## Fields\n\n| shape | family |\n`;
    const sent = requests.length;
    const [scoutId] = await children.spawn([{ task: scout(path), cwd }, { task: 'lead: continue the pathfind', cwd }], cwd);
    await until(() => !children.active);
    assert.equal(children.history.records.get(scoutId)?.state, 'completed');
    assert.equal(children.history.records.get(scoutId)?.pack, undefined, 'nothing pinned at dispatch');
    assert.equal(readFileSync(path, 'utf8'), fields.content, "the lead's Fields write went through");
    const after = requests.slice(sent);
    assert.equal(after.length, 3, 'the scout, then the lead writes and answers');
    assert.ok(after.every(r => !r.payload.includes(PACK_BODY)), 'no call carries the procedure');
    skills = [];
    await children.spawn([{ task: scout(path), cwd }], cwd);
    await until(() => !children.active);
  } finally { await children.close(); removeDir(dir); }
});

test('lead side: confirmation pins the procedure until step 5; owner confirmations need his words and the current shapes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-pathfinder-unit-'));
  try {
    const path = runFile(dir), entries: { type: string; customType?: string; data?: unknown }[] = [];
    const append = (customType: string, data: unknown) => { entries.push({ type: 'custom', customType, data }); };
    const pack = { name: 'field-map', source: SKILL, sha: 'x', text: PACK_BODY };
    const deps = { run: () => undefined, userSaid: (q: string) => q === 'yes, shape a' };
    const hash = shapesHash(SHAPES.map(s => `- ${s}`));
    const confirmed = readFileSync(path, 'utf8').replace('Sub-problems', `Shape confirmed: owner "yes, shape a" shapes ${hash}\n\nSub-problems`);
    assert.match(unconfirmed(parseRunFile(confirmed.replace('yes, shape a', 'go ahead')), deps) ?? '', /never said/);
    assert.match(unconfirmed(parseRunFile(confirmed.replace(hash, '00000000')), deps) ?? '', /shapes changed since the user/);
    assert.equal(leadToolCall('write', { path, content: `${confirmed}\n## Fields\n\nrows\n` }, dir, deps, entries, () => undefined, append)?.block, true, 'no pack, no stage');
    assert.equal(leadToolCall('write', { path, content: confirmed }, dir, deps, entries, () => pack, append), undefined);
    writeFileSync(path, confirmed);
    assert.equal(leadPack(entries, deps)?.text, PACK_BODY, 'pinned at confirmation');
    assert.equal(leadToolCall('edit', { path, edits: [{ oldText: 'Sub-problems', newText: '## Fields\n\nrows\n\nSub-problems' }] }, dir, deps, entries, () => undefined, append), undefined);
    writeFileSync(path, `${confirmed}\n## First principle\n\none\n`);
    assert.equal(leadPack(entries, deps), undefined, 'gone once step 5 starts');
    assert.equal(leadToolCall('write', { path: join(dir, 'notes.md'), content: '## Fields' }, dir, deps, entries, () => undefined, append), undefined, 'other files untouched');
  } finally { removeDir(dir); }
});

// Protects quota: in the 2026-12-05 skills pilot every lead (9/9) wrote its run file through bash, past the write/edit gate. A shell
// command that visibly writes a Fields heading is refused before it runs; one that hides it is undone after, and told so.
test("Pathfinder gate on the lead's shell writes: a visible Fields heading is refused before the command runs, a hidden one is put back after", async () => {
  for (const [command, refusal] of [
    [(path: string) => `printf '\\n## Fields\\n\\n| shape | family |\\n' >> ${path}`, /Refused: this command writes a Fields heading/],
    [() => `H='#'; printf "\\n$H$H Fie""lds\\n\\nrow\\n" >> pathfinder.md`, /put back as it was before the command/],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'optchat-pathfinder-bash-'));
    const path = runFile(dir), before = readFileSync(path, 'utf8');
    const { make } = await setup(dir, () => [], { name: 'bash', arguments: { command: command(path) } });
    const children = make(), cwd = join(dir, 'work');
    try {
      const [lead] = await children.spawn([{ task: 'lead: continue the pathfind', cwd }], cwd);
      await until(() => !children.active);
      assert.equal(readFileSync(path, 'utf8'), before, 'the run file has no Fields section after the command');
      const result = children.retained(lead).find(m => m.role === 'toolResult');
      assert.ok(result && result.role === 'toolResult' && result.isError && refusal.test(textContent(result.content)), command(path));
    } finally { await children.close(); removeDir(dir); }
  }
});

test('shell gate: background and cd paths are checked; once the shapes are confirmed a shell Fields write stands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-pathfinder-shell-'));
  try {
    const path = runFile(dir), work = join(dir, 'work'), shell = new ShellGate();
    const deps = { run: () => undefined, userSaid: (q: string) => q === 'yes' };
    assert.equal(shell.call('b1', 'background', { command: "echo '## Fields' >> pathfinder.md", cwd: work }, dir, deps, [])?.block, true, 'background, before it runs');
    assert.equal(shell.call('c1', 'bash', { command: `cd ${work} && echo '## Fields' >> pathfinder.md` }, dir, deps, [])?.block, true, 'a run file reached through cd');
    const confirmed = readFileSync(path, 'utf8').replace('Sub-problems', `Shape confirmed: owner "yes" shapes ${shapesHash(SHAPES.map(s => `- ${s}`))}\n\nSub-problems`);
    writeFileSync(path, confirmed);
    assert.equal(shell.call('ok', 'bash', { command: `echo '## Fields' >> ${path}` }, dir, deps, []), undefined);
    writeFileSync(path, `${confirmed}\n## Fields\n`);
    assert.equal(shell.result('ok', []), undefined);
    assert.ok(readFileSync(path, 'utf8').includes('## Fields'), 'kept');
  } finally { removeDir(dir); }
});
