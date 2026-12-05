// A process that dies by SIGKILL at a chosen point of a board delivery, for board-crash.test.ts.
// argv: <board dir> <recipient store file> <phase: after-commit | after-receive>
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { Board } from '../../src/board/board.ts';
import { drain, deliveryTag } from '../../src/board/inbox.ts';

const [dir, store, phase] = process.argv.slice(2);
const board = new Board(dir);
if (phase === 'after-commit') {
  board.do('lead', { type: 'authorize', id: 'a1', words: 'go', scope: 's', operations: ['research'], policy: 'v1' });
  board.do('lead', { type: 'create', task: { id: 't1', auth: 'a1', title: 'one', goal: 'g' } });
  board.do('orchestrator', { type: 'claim', task: 't1' });
  board.do('worker:t1#1', { type: 'submit', task: 't1', attempt: 1, evidence: { kind: 'no_change', reason: 'x' } });
  process.kill(process.pid, 'SIGKILL'); // The submission and its review item are on disk; nobody was woken.
}
if (phase === 'after-receive') {
  await drain(board, to => to.startsWith('reviewer:'), {
    received: id => existsSync(store) && readFileSync(store, 'utf8').includes(deliveryTag(id)),
    deliver: d => { appendFileSync(store, `${deliveryTag(d.id)} ${d.text.split('\n')[0]}\n`); process.kill(process.pid, 'SIGKILL'); }, // Kept, never acknowledged.
  });
}
