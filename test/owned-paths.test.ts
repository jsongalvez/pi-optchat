// Protects: run-record integrity. A task whose owned path names its repo absolutely must accept the repo's own files
// (git reports them repo-relative), or finished work is refused and its quota wasted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { outOfScope } from '../src/board/evidence.ts';

test('absolute or ~ owned paths match repo-relative files; paths outside the repo still refuse', () => {
  const repo = { path: '~/Work/owner', branch: 'master' };
  const files = ['grants.md', 'scripts/check_grants.py'];
  assert.deepEqual(outOfScope({ owned: [homedir() + '/Work/owner'], derived: [], repo }, files), []);
  assert.deepEqual(outOfScope({ owned: ['~/Work/owner/scripts'], derived: [], repo }, files), ['grants.md']);
  assert.deepEqual(outOfScope({ owned: ['/etc'], derived: [], repo }, files), files);
});
