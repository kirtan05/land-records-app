import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, cpSync, writeFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RUN = fileURLToPath(new URL('../runners/run-village-mutations.mjs', import.meta.url));
const MOCK = fileURLToPath(new URL('./fixtures/mutations-mock', import.meta.url));
const run = (mock, out, ...a) => spawnSync(process.execPath, [RUN, '--name=Bhalej', `--mock=${mock}`, `--out=${out}`, '--months=2026-08..2026-09', ...a], { encoding: 'utf8' });

test('mutations --mock: month files, pager followed, empty month kept, fresh months skipped', () => {
  const out = mkdtempSync(join(tmpdir(), 'mut-'));
  const r = run(MOCK, out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const sep = JSON.parse(readFileSync(join(out, 'Bhalej_mutations/2026-09.json'), 'utf8'));
  assert.deepEqual(sep.entries.map((e) => e.entry_no), ['1234', '1235', '1236']);
  assert.equal(sep.pages, 2);
  assert.deepEqual(sep.entries[0].surveys, [{ raw: '૧૦૧/૨', token: '101_2' }, { raw: '૧૦૨', token: '102' }]);
  assert.deepEqual(sep.entries[0].parties, ['પક્ષ-અ', 'પક્ષ-બ']);
  const aug = JSON.parse(readFileSync(join(out, 'Bhalej_mutations/2026-08.json'), 'utf8'));
  assert.equal(aug.count, 0);
  assert.match(aug.site_said, /મળેલ નથી/);
  assert.match(run(MOCK, out).stdout, /to fetch 0/);
});

test('mutations --diff: new and changed entries against the previous fetch', () => {
  const out = mkdtempSync(join(tmpdir(), 'mut-'));
  assert.equal(run(MOCK, out).status, 0);
  const m2 = mkdtempSync(join(tmpdir(), 'mock-'));
  cpSync(MOCK, m2, { recursive: true });
  const p1 = join(m2, 'result-2026-09.html');
  writeFileSync(p1, readFileSync(p1, 'utf8').replace('<td>બાકી</td>', '<td>પ્રમાણિત</td>')
    .replace('</tr>\n<tr><td colspan', '</tr>\n<tr><td>૧૨૪૦</td><td>૨૮/૦૯/૨૦૨૬</td><td>વેચાણ</td><td>બાકી</td><td>૪૦૦</td><td></td></tr>\n<tr><td colspan'));
  const r = run(m2, out, '--refetch', '--diff');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /2026-09: 1 new, 1 changed, 0 gone/);
  assert.match(r.stdout, /\+ નોંધ ૧૨૪૦/);
  assert.match(r.stdout, /~ નોંધ ૧૨૩૫ .*પ્રમાણિત/);
  assert.match(r.stdout, /2026-08: 0 new, 0 changed|2026-08: first fetch/);
  assert.equal(readdirSync(join(out, 'Bhalej_mutations/_history')).filter((f) => f.startsWith('2026-09@')).length, 1);
  assert.match(spawnSync(process.execPath, [RUN, '--name=Bhalej', `--out=${out}`, '--months=2026-09', '--diff-only'], { encoding: 'utf8' }).stdout, /1 new, 1 changed/);
});
