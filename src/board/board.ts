/** The swarm board: one append-only journal per profile (`swarm/board.jsonl`), written only by the Pi that holds the profile lock,
 * through `do`. Each line is one accepted command with the deliveries it created, so a transition and its obligations are durable
 * together (fsynced) before anyone is woken; a wake is only a hint. `tasks.json` beside it is a derived projection for outside
 * readers (Rex, scripts), rewritten after each line and never read back. */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, truncateSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { appendJson, atomicWrite } from '../store.ts';
import { plan, type BoardEvent, type Command } from './reduce.ts';
import { emptyState, type Actor, type BoardState, type Delivery, type Recipient } from './types.ts';
import { projection } from './status.ts';

export class BoardRefusal extends Error {}
export const boardDirectory = (profileDirectory: string) => join(profileDirectory, 'swarm');

/** Creates the directory and fsyncs its parent, so the journal's directory entry survives a crash. */
function ensureDirectory(dir: string) {
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const parent = openSync(dirname(dir), 'r');
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

/** `readOnly`: for a process that does not hold the profile (a status reader, the Rex tab): creates and repairs nothing, and `do` throws;
 * a torn last line is skipped, as the owner may be writing it. */
export interface BoardOptions { now?: () => Date; warn?: (text: string) => void; projection?: boolean; readOnly?: boolean }
export class Board {
  readonly state: BoardState = emptyState();
  readonly file: string;
  private size = 0;
  private readonly listeners = new Set<(event: BoardEvent) => void>();
  private readonly now: () => Date;
  /** Opens or creates the board in dir. A torn last line (a write cut by a crash) is cut off and said; any other bad line refuses. */
  constructor(readonly dir: string, private readonly options: BoardOptions = {}) {
    this.now = options.now ?? (() => new Date());
    if (!options.readOnly) ensureDirectory(dir);
    this.file = join(dir, 'board.jsonl');
    const data = existsSync(this.file) ? readFileSync(this.file) : Buffer.alloc(0);
    let end = data.length;
    if (end && data[end - 1] !== 0x0a) {
      const cut = data.lastIndexOf(0x0a) + 1;
      end = cut;
      if (!options.readOnly) truncateSync(this.file, cut);
      if (!options.readOnly) options.warn?.(`Swarm board: cut a torn last line (${data.length - cut} bytes) left by a crash; that command never happened.`);
    }
    const lines = data.subarray(0, end).toString('utf8').split('\n').filter(Boolean);
    for (const [index, line] of lines.entries()) {
      const where = `${this.file}:${index + 1}`;
      let event: BoardEvent;
      try { event = JSON.parse(line); } catch { throw new Error(`Swarm board ${where} is damaged; refusing to open it.`); }
      if (event.seq !== this.state.seq + 1) throw new Error(`Swarm board ${where} is out of order; refusing to open it.`);
      const result = plan(this.state, event.actor, event.cmd, event.at, event.seq, true);
      if ('refused' in result) throw new Error(`Swarm board ${where} replays as refused (${result.refused}); refusing to open it.`);
      result.commit(event.deliveries);
    }
    this.size = end;
    // Old numbered authorizations are closed once, by a new journal line; nothing already written is changed or dropped.
    if (!options.readOnly && [...this.state.auths.values()].some(a => a.state === 'active' || a.state === 'held')) this.do('system', { type: 'close_legacy' });
  }
  /** Gives a command as actor. Refused commands throw BoardRefusal and change nothing; accepted ones are on disk when this returns. */
  do(actor: Actor, cmd: Command): BoardEvent {
    if (this.options.readOnly) throw new Error('This board was opened read-only.');
    const at = this.now().toISOString(), seq = this.state.seq + 1;
    const result = plan(this.state, actor, cmd, at, seq);
    if ('refused' in result) throw new BoardRefusal(result.refused);
    const event: BoardEvent = { seq, at, actor, cmd, deliveries: result.deliveries };
    this.size = appendJson(this.file, event, this.size);
    result.commit(event.deliveries);
    if (this.options.projection !== false) {
      try { atomicWrite(join(this.dir, 'tasks.json'), JSON.stringify(projection(this.state, this.now()), null, 1)); }
      catch (error) { this.options.warn?.(`Swarm board view not written: ${String(error)}`); }
    }
    for (const listener of this.listeners) try { listener(event); } catch (error) { this.options.warn?.(`Swarm board listener failed: ${String(error)}`); }
    return event;
  }
  /** Deliveries not yet received, oldest first; owner to-dos are in state.todos instead. */
  pending(to?: (recipient: Recipient) => boolean): (Delivery & { at: string })[] {
    return [...this.state.deliveries.values()].filter(d => d.to !== 'owner' && !this.state.acked.has(d.id) && (!to || to(d.to)));
  }
  /** Records that a delivery was received. Idempotent: a second ack (after a crash replayed it) returns false and writes nothing. */
  ack(id: string) {
    if (this.state.acked.has(id)) return false;
    this.do('system', { type: 'ack', delivery: id }); return true;
  }
  subscribe(listener: (event: BoardEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  date() { return this.now(); }
}
