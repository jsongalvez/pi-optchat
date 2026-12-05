/** The owner's board view in Pi (Alt+S, or /optchat swarm): full screen, read-only, the same projection as the status tool and
 * the Rex tab. Owner to-dos and problems first, then each task: who owes what, its attempt, evidence, spend. Esc closes. */
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { matchesKey, truncateToWidth, type Component, type Focusable } from '@earendil-works/pi-tui';
import type { BoardView } from './status.ts';

type Tone = 'accent' | 'warning' | 'error' | 'muted' | 'success' | 'dim';
export interface ViewOptions { view: () => BoardView; subscribe: (redraw: () => void) => () => void; rows: () => number; redraw: () => void; done: () => void; color: (tone: Tone, text: string) => string }

/** The view's lines at a width, without color: tests and the Rex tab read the same rows. */
export function boardLines(v: BoardView, color: (tone: Tone, text: string) => string = (_t, s) => s): string[] {
  const lines: string[] = [];
  if (v.todos.length) lines.push(color('warning', `Owner to-dos (${v.todos.length})`), ...v.todos.map(t => `  [${t.id}] ${t.text}`), '');
  if (v.problems.length) lines.push(color('error', `Problems (${v.problems.length})`), ...v.problems.map(p => `  ${p}`), '');
  lines.push(color('accent', 'Task            State       Attempt        Owes                               Spend      Evidence'));
  for (const t of v.tasks) {
    const spend = t.cost ? `$${t.cost.usd.toFixed(2)}${t.cost.unknown ? '+?' : ''}` : '';
    const row = `${t.id.padEnd(15)} ${t.state.padEnd(11)} ${(t.attempt ? `${t.attempt} ${t.attemptState}` : '').padEnd(14)} ${t.owes.padEnd(34)} ${spend.padEnd(10)} ${t.evidence ?? ''}`;
    lines.push(t.problem ? color('error', row) : t.owes === 'nobody' ? color('dim', row) : row);
    lines.push(color('muted', `  ${t.title}${t.since ? ` · since ${t.since.slice(11, 16)}` : ''}${t.landed ? ` · landed ${t.landed.slice(0, 10)}` : ''}`));
  }
  if (!v.tasks.length) lines.push(color('muted', '  No tasks yet.'));
  lines.push('');
  if (v.inbox.length) lines.push(`Undelivered: ${v.inbox.map(i => `${i.to} ${i.count}`).join(', ')}`);
  if (v.spend) lines.push(`Spend (${v.spend.coverage}): $${v.spend.usd.toFixed(2)}${v.spend.capUsd !== undefined ? ` of $${v.spend.capUsd}` : ''} · ${v.spend.tokens} tokens${v.spend.unknown ? ` · ${v.spend.unknown} calls unpriced` : ''}`);
  if (v.quota) lines.push(v.quota);
  for (const a of v.auths.filter(a => a.state === 'active' || a.state === 'held')) lines.push(color('muted', `Authorization ${a.id} (${a.state}, ${a.open} open): "${a.words.slice(0, 80)}"`));
  return lines;
}

export class BoardScreen implements Component, Focusable {
  focused = true;
  private scroll = 0;
  private ended = false;
  private readonly stop: () => void;
  private readonly timer: ReturnType<typeof setInterval>;
  constructor(private readonly o: ViewOptions) {
    this.stop = o.subscribe(() => o.redraw());
    this.timer = setInterval(() => o.redraw(), 30_000); this.timer.unref();
  }
  private finish() { if (this.ended) return; this.ended = true; this.stop(); clearInterval(this.timer); this.o.done(); }
  dispose() { this.finish(); }
  invalidate() {}
  handleInput(data: string) {
    if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c') || matchesKey(data, 'alt+s')) return this.finish();
    if (matchesKey(data, 'down')) this.scroll++;
    if (matchesKey(data, 'up')) this.scroll = Math.max(0, this.scroll - 1);
    if (matchesKey(data, 'pageDown')) this.scroll += 10;
    if (matchesKey(data, 'pageUp')) this.scroll = Math.max(0, this.scroll - 10);
    this.o.redraw();
  }
  render(width: number): string[] {
    let body: string[];
    try { body = boardLines(this.o.view(), this.o.color); } catch (error) { body = [this.o.color('error', `Board unreadable: ${String(error)}`)]; }
    const height = Math.max(3, Math.floor(this.o.rows() * 0.85) - 4);
    this.scroll = Math.min(this.scroll, Math.max(0, body.length - height));
    const rule = this.o.color('dim', '─'.repeat(width));
    return [rule, this.o.color('accent', ' Swarm board (read-only)'), rule, ...body.slice(this.scroll, this.scroll + height), rule,
      this.o.color('muted', ' ↑↓ scroll · Esc close · the lead acts with the swarm tool')].map(line => truncateToWidth(line, width));
  }
}

export function showBoard(ctx: ExtensionContext, o: Pick<ViewOptions, 'view' | 'subscribe'>) {
  return ctx.ui.custom<void>((tui, theme, _keys, done) => new BoardScreen({ ...o, rows: () => tui.terminal.rows, redraw: () => tui.requestRender(), done: () => done(undefined),
    color: (tone, text) => theme.fg(tone as never, text) }));
}
