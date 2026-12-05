// Temp dirs a test makes, deleted when its file ends (leaked swarm temp dirs fill /). Use scratch('prefix-') instead of mkdtempSync(join(tmpdir(), 'prefix-')).
import { after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const made: string[] = [];
export const scratch = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); made.push(dir); return dir; };
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
