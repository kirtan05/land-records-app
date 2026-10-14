import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RUN = fileURLToPath(new URL('../runners/run-village-oldnew.mjs', import.meta.url));
const MOCK = fileURLToPath(new URL('./fixtures/oldnew-mock', import.meta.url));
const run = (out, ...a) => spawnSync(process.execPath, [RUN, '--name=Bhalej', `--mock=${MOCK}`, `--out=${out}`, ...a], { encoding: 'utf8' });

test('oldnew --mock: rows, tokens, answered, resumable state', () => {
  const out = mkdtempSync(join(tmpdir(), 'oldnew-'));
  const r = run(out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const res = JSON.parse(readFileSync(join(out, 'Bhalej_oldnew/oldnew_Bhalej.json'), 'utf8'));
  // result-11 is a whole-table page (two old surveys); result-12 lists only the new number.
  assert.deepEqual(res.rows.map((x) => [x.old_token, x.new_token]), [['101_2', '501'], ['101_2', '502'], ['102', '503'], ['102', '503']]);
  assert.equal(res.rows[3].area, '૦-૨૦-૦૦');
  const st = JSON.parse(readFileSync(join(out, '_village-state/oldnew-Bhalej.json'), 'utf8'));
  assert.equal(st.items['103'].status, 'answered');
  assert.equal(st.summary.remaining, 0);
  assert.match(run(out, '--status').stdout, /"done":2/);
  assert.match(run(out).stdout, /this session 0/);       // nothing left: no resubmits
});

test('oldnew --mock: a block page exits 3, an unknown layout exits 5', () => {
  const out = mkdtempSync(join(tmpdir(), 'oldnew-'));
  const m = mkdtempSync(join(tmpdir(), 'mock-'));
  spawnSync('cp', [join(MOCK, 'form.html'), m]);
  spawnSync('sh', ['-c', `echo '<title>Web Page Blocked</title>FortiWeb' > ${m}/result-11.html`]);
  assert.equal(spawnSync(process.execPath, [RUN, '--name=Bhalej', `--mock=${m}`, `--out=${out}`]).status, 3);
  spawnSync('sh', ['-c', `echo '<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table>' > ${m}/result-11.html`]);
  assert.equal(spawnSync(process.execPath, [RUN, '--name=Bhalej', `--mock=${m}`, `--out=${mkdtempSync(join(tmpdir(), 'o-'))}`]).status, 5);
});
