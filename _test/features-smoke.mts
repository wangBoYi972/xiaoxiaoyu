import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { addUsage, emptyUsage } from '../src/main/agent/usage.ts';
import { beginCheckpoint, rememberBeforeWrite, restoreCheckpoint } from '../src/main/agent/checkpoints.ts';
import { parseGitStatus } from '../src/main/agent/git-status.ts';
import { searchMentions } from '../src/main/agent/mentions.ts';

const summed = addUsage(addUsage(emptyUsage(), { inputTokens: 10, outputTokens: 4 }), { inputTokens: 3, outputTokens: 2 });
assert.deepEqual(summed, { inputTokens: 13, outputTokens: 6 });

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xxy-checkpoint-'));
const file = path.join(dir, 'note.txt');
await fs.writeFile(file, 'old', 'utf8');
const id = beginCheckpoint(dir);
await rememberBeforeWrite(id, file, 'old');
await fs.writeFile(file, 'new', 'utf8');
const created = path.join(dir, 'fresh.txt');
await rememberBeforeWrite(id, created, null);
await fs.writeFile(created, 'fresh', 'utf8');
const restored = await restoreCheckpoint(id);
assert.equal(await fs.readFile(file, 'utf8'), 'old');
await assert.rejects(fs.access(created));
assert.equal(restored.restored.length, 2);

const marks = parseGitStatus(' M src/a.ts\n?? src/b.ts\nD  gone.ts\n');
assert.equal(marks.get('src/a.ts'), 'modified');
assert.equal(marks.get('src/b.ts'), 'untracked');
assert.equal(marks.get('gone.ts'), 'deleted');

const sample = path.join(dir, 'sample.ts');
await fs.writeFile(sample, 'export function loadUsage() {}\n', 'utf8');
const hits = await searchMentions(dir, 'loadUsage');
assert.ok(hits.some((hit) => hit.kind === 'symbol' && hit.label.includes('loadUsage')));

console.log('features smoke ok');
