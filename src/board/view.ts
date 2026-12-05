/** The owner's swarm board, laid out like agy's: one header line (done/total, blocked, spend, each service's usage), owner to-dos
 * and problems right under it, then one line per task (status dot, title, model, what it is doing now, run time, cost). Finished and
 * cancelled tasks hide behind a key; Enter opens a task's details (its ID, goal, latest report, commits, spend), Esc goes back.
 * The same lines serve Alt+S, /optchat swarm as text, the Rex tab (scripts/swarm-status.ts) and, cut to one line, the row under the
 * prompt. Read-only; IDs, attempts and hashes appear only in details. Color marks only status and problems. */
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { matchesKey, truncateToWidth as cut, visibleWidth, wrapTextWithAnsi, type Component, type Focusable } from '@earendil-works/pi-tui';
import type { Board } from './board.ts';
import { projection, type BoardView, type TaskRow } from './status.ts';

export type Tone = 'accent' | 'warning' | 'error' | 'muted' | 'success' | 'dim';
type Color = (tone: Tone, text: string) => string;
const plain: Color = (_t, s) => s;
/** Cut to the width with a plain ellipsis (the default adds a color reset, noise in the text views). */
const truncateToWidth = (text: string, width: number) => { const out = cut(text, width, '…'); return text.includes('\x1b') ? out : out.replaceAll('\x1b[0m', ''); };
/** What a live run is doing, in plain words, by its run ID (from Children.live); undefined when it is not live here. */
export type Activity = (run: string) => string | undefined;
export interface ListOptions { width: number; showFinished?: boolean; selected?: number; color?: Color; activity?: Activity; now?: Date }

type Status = 'working' | 'waiting' | 'blocked' | 'done';
export const isFinished = (t: TaskRow) => t.state === 'accepted' || t.state === 'cancelled';
function statusOf(t: TaskRow): Status {
  if (isFinished(t)) return 'done';
  if (t.state === 'blocked') return 'blocked';
  return t.state === 'claimed' && (t.attemptState === 'running' || t.attemptState === 'silent') ? 'working' : 'waiting';
}
const DOT: Record<Status, [string, Tone]> = { working: ['●', 'success'], waiting: ['○', 'muted'], blocked: ['■', 'error'], done: ['✓', 'dim'] };
const dot = (t: TaskRow, color: Color) => { const [glyph, tone] = DOT[statusOf(t)]; return color(t.problem ? 'error' : tone, glyph); };

/** 45s, 12m, 3h05m, 2d4h. */
export function age(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000)), m = Math.floor(s / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
  return d ? `${d}d${h % 24}h` : h ? `${h}h${String(m % 60).padStart(2, '0')}m` : m ? `${m}m` : `${s}s`;
}
const since = (iso: string | undefined, now: Date) => iso ? now.getTime() - Date.parse(iso) : 0;
const shortModel = (model?: string) => model ? model.slice(model.indexOf('/') + 1) : 'default model';
const cost = (t: TaskRow) => t.cost ? `$${t.cost.usd.toFixed(2)}${t.cost.unknown ? '+?' : ''}` : '';
function runTime(t: TaskRow, now: Date) {
  if (!t.started) return '';
  const end = statusOf(t) === 'working' ? now.getTime() : Date.parse(t.updated ?? t.started);
  return age(end - Date.parse(t.started));
}
const titleOf = (view: BoardView) => { const m = new Map(view.tasks.map(t => [t.id, t.title])); return (id: string) => m.get(id) ?? id; };

/** What the task is doing now, or who owes it what, in plain words. */
export function doing(t: TaskRow, view: BoardView, o: { activity?: Activity; now: Date }): string {
  if (t.attemptState === 'silent' && t.state === 'claimed') return `no progress for ${age(since(t.since, o.now))}`;
  const [reason = '', ...rest] = (t.blocked ?? '').split(': '), note = rest.join(': ');
  switch (t.state) {
    case 'queued': return t.owes.startsWith('waits for ') ? `waits for ${t.owes.slice(10).split(', ').map(titleOf(view)).join(', ')}` : 'waiting to start';
    case 'claimed': return (t.run && o.activity?.(t.run)) ?? 'working';
    case 'submitted': return 'waiting for review';
    case 'reviewed': return 'review passed, waiting to be accepted';
    case 'sent_back': return t.report?.startsWith('review sent') ? 'sent back by review, waiting for a new try' : 'stopped, waiting for a new try';
    case 'blocked': return reason === 'owner' ? `needs you: ${note}` : `blocked on ${reason.replace('_', ' ')}: ${note}`;
    case 'accepted': return t.landed ? 'landed' : t.owes === 'nobody' ? 'done' : 'accepted, waiting to land';
    case 'cancelled': return 'cancelled';
  }
}

/** Left part, then the right part right-aligned; the left is cut so the right always shows. */
function fit(left: string, right: string, width: number) {
  if (!right) return truncateToWidth(left, width);
  const room = width - visibleWidth(right) - 2;
  if (room < 20) return truncateToWidth(`${left}  ${right}`, width);
  const l = truncateToWidth(left, room);
  return `${l}${' '.repeat(width - visibleWidth(l) - visibleWidth(right))}${right}`;
}

/** The header line; the usage readings go on a second line when one line cannot hold them whole. */
export function header(view: BoardView, width: number, color: Color = plain): string[] {
  const counted = view.tasks.filter(t => t.state !== 'cancelled'), done = counted.filter(t => t.state === 'accepted').length;
  const blocked = view.tasks.filter(t => statusOf(t) === 'blocked').length;
  const spend = view.spend ? ` · $${view.spend.usd.toFixed(2)}${view.spend.unknown ? '+?' : ''}` : '';
  const usage = !view.quota ? '' : view.quota.startsWith('quota not metered') ? 'usage not metered' : view.quota;
  const head = `swarm · ${done}/${counted.length} done · ${blocked ? color('error', `${blocked} blocked`) : '0 blocked'}${spend}`;
  if (!usage) return [truncateToWidth(head, width)];
  return visibleWidth(head) + 3 + visibleWidth(usage) <= width ? [`${head} · ${usage}`] : [truncateToWidth(head, width), truncateToWidth(`usage ${usage}`, width)];
}

/** Owner to-dos, then problems: the lines right under the header. */
export function alerts(view: BoardView, width: number, color: Color = plain): string[] {
  const title = titleOf(view), now = new Date(view.at);
  const todos = view.todos.map(t => color('warning', '! ') + `Needs you: ${t.task ? `${title(t.task)}: ${t.text.replace(`${t.task}: `, '')}` : t.text}`);
  const tasks = view.tasks.filter(t => t.problem && !(t.state === 'blocked' && t.blocked?.startsWith('owner:')));
  const problems = tasks.map(t => color('error', '! ') + `${t.title}: ${doing(t, view, { now })}`);
  const other = view.problems.length - view.tasks.filter(t => t.problem).length;
  if (other > 0) problems.push(color('error', '! ') + `${other} question${other > 1 ? 's' : ''} between workers past ${other > 1 ? 'their' : 'its'} deadline`);
  return [...todos, ...problems].map(line => truncateToWidth(line, width));
}

/** The tasks the list shows, in order: problems first, finished last (and only when shown). */
export const visibleTasks = (view: BoardView, showFinished = false) => view.tasks.filter(t => showFinished || !isFinished(t));

export function taskLine(t: TaskRow, view: BoardView, o: ListOptions & { mark?: boolean }): string {
  const color = o.color ?? plain, now = o.now ?? new Date(view.at), what = doing(t, view, { activity: o.activity, now });
  const gutter = o.mark ? color('accent', '› ') : '  ';
  // A long title keeps room for the model and what it is doing.
  const left = `${gutter}${dot(t, color)} ${truncateToWidth(t.title, Math.max(16, Math.floor(o.width * 0.4)))}  ${shortModel(t.model)}  ${t.problem ? color('error', what) : what}`;
  return fit(left, [runTime(t, now), cost(t)].filter(Boolean).join('  '), o.width);
}

/** The whole board as lines: header, to-dos and problems, one line per task, and the count of finished ones hidden. */
export function boardLines(view: BoardView, o: ListOptions): string[] {
  const color = o.color ?? plain, shown = visibleTasks(view, o.showFinished), hidden = view.tasks.length - shown.length;
  const lines = [...header(view, o.width, color), ...alerts(view, o.width, color)];
  lines.push(...shown.map((t, i) => taskLine(t, view, { ...o, mark: i === o.selected })));
  if (!view.tasks.length) lines.push(color('muted', '  No tasks yet.'));
  else if (!shown.length) lines.push(color('muted', '  Nothing open.'));
  if (hidden && !o.showFinished) lines.push(color('muted', `  ${hidden} finished hidden`));
  return lines;
}

/** One task in full: the only place its ID, attempts, commits and full report show. */
export function detailLines(t: TaskRow, view: BoardView, o: ListOptions): string[] {
  const color = o.color ?? plain, now = o.now ?? new Date(view.at), pad = 11, room = Math.max(20, o.width - pad);
  const field = (label: string, text: string | undefined) => !text ? [] : wrapTextWithAnsi(text, room).map((line, i) => `${(i ? '' : label).padEnd(pad)}${line}`);
  const c = t.cost;
  return [
    `${dot(t, color)} ${t.title}`, '',
    ...field('Task', `${t.id} · ${t.state}${t.attempt ? ` · try ${t.attempts} (${t.attemptState})` : ''}`),
    ...field('Now', doing(t, view, { activity: o.activity, now })),
    ...field('Owes', t.owes),
    ...field('Model', t.model ?? 'the profile\'s subagent model'),
    ...field('Run time', t.started ? `${runTime(t, now)} (started ${t.started.slice(0, 16).replace('T', ' ')})` : 'not started'),
    ...field('Spend', c ? `$${c.usd.toFixed(2)} normalized API · ${c.tokens} tokens (${c.cacheRead} cached)${c.unknown ? ` · ${c.unknown} calls without a price` : ''}` : 'nothing metered'),
    ...field('Latest', t.news ? `${t.news.text} · ${age(since(t.news.at, now))} ago` : undefined),
    ...field('Report', t.report),
    ...t.commits.flatMap((commit, i) => field(i ? '' : 'Commits', commit)),
    ...field('Evidence', t.evidence && !t.evidence.startsWith('commit') ? t.evidence : undefined),
    ...field('Blocked', t.blocked),
    '', ...field('Goal', t.goal),
  ].map(line => truncateToWidth(line, o.width));
}

/** The one line under the prompt: counts and the newest event, or Done when every task is finished. */
export function swarmRow(view: BoardView, width: number, color: Color = plain, key = 'Alt+S'): string[] {
  if (!view.tasks.length) return [];
  const now = new Date(view.at), counted = view.tasks.filter(t => t.state !== 'cancelled'), done = counted.filter(t => t.state === 'accepted').length;
  const all = view.tasks.every(isFinished), blocked = view.tasks.filter(t => statusOf(t) === 'blocked').length, working = view.tasks.filter(t => statusOf(t) === 'working').length;
  const news = view.tasks.filter(t => t.news).sort((x, y) => y.news!.at.localeCompare(x.news!.at))[0];
  const mark = all ? color('dim', '✓') : blocked ? color('error', '■') : view.problems.length ? color('error', '●') : working ? color('success', '●') : color('muted', '○');
  const parts = [`${mark} swarm`, all ? 'Done' : `${done}/${counted.length} done`, ...working && !all ? [`${working} working`] : [],
    ...blocked ? [color('error', `${blocked} blocked`)] : [], ...view.todos.length ? [color('warning', `${view.todos.length} need${view.todos.length > 1 ? '' : 's'} you`)] : [],
    ...news ? [`${news.title}: ${news.news!.text} ${age(since(news.news!.at, now))} ago`] : []];
  return [fit(parts.join(' · '), color('dim', `${key} board`), width)];
}

/** Mounts the row under the prompt; it redraws on board changes, run changes, and each minute for the ages. */
export function mountSwarmRow(ctx: ExtensionContext, o: { board: () => Board | undefined; changed: (redraw: () => void) => () => void; hidden: () => boolean; key: string }) {
  let redraw = () => {}, watched: Board | undefined, unwatch: (() => void) | undefined;
  const timer = setInterval(() => redraw(), 60_000); timer.unref();
  ctx.ui.setWidget('optchat-swarm', (tui, theme) => {
    redraw = () => tui.requestRender();
    return { invalidate() {}, render(width: number) {
      const board = o.board();
      if (board !== watched) { unwatch?.(); watched = board; unwatch = board?.subscribe(() => redraw()); }
      if (!board || o.hidden()) return [];
      try { return swarmRow(projection(board.state, board.date()), width, (tone, text) => theme.fg(tone, text), o.key); }
      catch (error) { return [truncateToWidth(theme.fg('error', `swarm board unreadable: ${String(error)}`), width)]; }
    } };
  }, { placement: 'belowEditor' });
  const stop = o.changed(() => redraw());
  return () => { clearInterval(timer); stop(); unwatch?.(); ctx.ui.setWidget('optchat-swarm', undefined); };
}

/** A live run's tools in plain words. */
const TOOL_WORDS: Record<string, string> = { bash: 'running a command', read: 'reading files', edit: 'editing files', write: 'writing files', spawn: 'starting helpers',
  background: 'starting a background job', codemode: 'running tools', board_submit: 'submitting', board_ask: 'asking another worker', tell_parent: 'messaging the orchestrator' };
export function liveActivity(live: { tools: Map<string, { name: string }>; streaming?: unknown } | undefined): string | undefined {
  if (!live) return undefined;
  const tools = [...new Set([...live.tools.values()].map(t => TOOL_WORDS[t.name] ?? `using ${t.name}`))];
  return tools.length ? tools.join(', ') : live.streaming ? 'writing' : 'thinking';
}

export interface ViewOptions { view: () => BoardView; subscribe: (redraw: () => void) => () => void; rows: () => number; redraw: () => void; done: () => void; color: Color; activity?: Activity }

export class BoardScreen implements Component, Focusable {
  focused = true;
  private selected = 0;
  private scroll = 0;
  private showFinished = false;
  private detail: string | undefined;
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
  private read(): BoardView | Error { try { return this.o.view(); } catch (error) { return error instanceof Error ? error : new Error(String(error)); } }
  handleInput(data: string) {
    if (matchesKey(data, 'ctrl+c') || matchesKey(data, 'alt+s')) return this.finish();
    if (this.detail) {
      if (matchesKey(data, 'escape') || matchesKey(data, 'left') || matchesKey(data, 'backspace')) { this.detail = undefined; this.scroll = 0; }
      else if (matchesKey(data, 'down')) this.scroll++;
      else if (matchesKey(data, 'up')) this.scroll = Math.max(0, this.scroll - 1);
      return this.o.redraw();
    }
    if (matchesKey(data, 'escape')) return this.finish();
    const view = this.read(), shown = view instanceof Error ? [] : visibleTasks(view, this.showFinished);
    if (matchesKey(data, 'down')) this.selected = Math.min(this.selected + 1, Math.max(0, shown.length - 1));
    else if (matchesKey(data, 'up')) this.selected = Math.max(0, this.selected - 1);
    else if (matchesKey(data, 'pageDown')) this.selected = Math.min(this.selected + 10, Math.max(0, shown.length - 1));
    else if (matchesKey(data, 'pageUp')) this.selected = Math.max(0, this.selected - 10);
    else if (matchesKey(data, 'return') && shown[this.selected]) { this.detail = shown[this.selected].id; this.scroll = 0; }
    else if (data === 'f') { this.showFinished = !this.showFinished; this.selected = 0; }
    this.o.redraw();
  }
  render(width: number): string[] {
    const { color } = this.o, view = this.read(), height = Math.max(4, Math.floor(this.o.rows() * 0.85) - 2);
    if (view instanceof Error) return [color('error', `Board unreadable: ${view.message}`), color('dim', 'Esc close')].map(l => truncateToWidth(l, width));
    const options = { width, color, activity: this.o.activity, showFinished: this.showFinished };
    const task = this.detail && view.tasks.find(t => t.id === this.detail);
    if (task) {
      const body = detailLines(task, view, options);
      this.scroll = Math.min(this.scroll, Math.max(0, body.length - height));
      return [...body.slice(this.scroll, this.scroll + height), color('dim', truncateToWidth(' ↑↓ scroll · Esc back', width))];
    }
    this.detail = undefined;
    const shown = visibleTasks(view, this.showFinished), hidden = view.tasks.filter(isFinished).length;
    this.selected = Math.min(this.selected, Math.max(0, shown.length - 1));
    const top = [...header(view, width, color), ...alerts(view, width, color)];
    const rows = shown.map((t, i) => taskLine(t, view, { ...options, mark: i === this.selected }));
    if (!rows.length) rows.push(color('muted', view.tasks.length ? '  Nothing open.' : '  No tasks yet.'));
    const room = Math.max(1, height - top.length);
    if (this.selected < this.scroll) this.scroll = this.selected;
    if (this.selected >= this.scroll + room) this.scroll = this.selected - room + 1;
    this.scroll = Math.min(this.scroll, Math.max(0, rows.length - room));
    const keys = ` ↑↓ select · Enter details · f ${this.showFinished ? 'Hide finished' : `Show finished (${hidden})`} · Esc close`;
    return [...top, ...rows.slice(this.scroll, this.scroll + room), color('dim', truncateToWidth(keys, width))];
  }
}

export function showBoard(ctx: ExtensionContext, o: Pick<ViewOptions, 'view' | 'subscribe' | 'activity'>) {
  return ctx.ui.custom<void>((tui, theme, _keys, done) => new BoardScreen({ ...o, rows: () => tui.terminal.rows, redraw: () => tui.requestRender(), done: () => done(undefined),
    color: (tone, text) => theme.fg(tone as never, text) }));
}
