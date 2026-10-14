import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { busyReasons, resolveVillage } from '../runners/lib/village-common.mjs';
import { REPO } from '../../core/repo-root.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'guard-'));

test('quiet machine: no reasons', () => {
  const out = tmp(); mkdirSync(join(out, '_village-state'));
  writeFileSync(join(out, '_village-state/X.loop.lock'), '');   // a lock file nobody holds
  assert.deepEqual(busyReasons({ outDir: out, profileDir: join(out, 'prof'), procs: [] }), []);
});

test('a held loop lock refuses', async () => {
  const out = tmp(); mkdirSync(join(out, '_village-state'));
  const lock = join(out, '_village-state/Bhalej.loop.lock');
  const holder = spawn('flock', [lock, 'sleep', '5']);
  await new Promise((r) => setTimeout(r, 300));
  try { assert.match(busyReasons({ outDir: out, procs: [] }).join('\n'), /Bhalej\.loop\.lock/); }
  finally { holder.kill(); }
});

test('loop, watchdog, runner and chrome-on-profile processes refuse; editors do not', () => {
  const prof = '/x/.chrome-profile-anyror-auto';
  const procs = [
    { pid: 11, argv: ['bash', 'packages/captcha/runners/village-loop.sh'] },
    { pid: 12, argv: ['/usr/bin/node', '/r/packages/captcha/runners/run-village-anyror.mjs', '--max=300'] },
    { pid: 13, argv: ['bash', 'packages/captcha/runners/village-watchdog.sh'] },
    { pid: 14, argv: ['/opt/google/chrome/chrome', `--user-data-dir=${prof}`] },
    { pid: 15, argv: ['vim', 'packages/captcha/runners/village-loop.sh'] },
  ];
  const why = busyReasons({ outDir: tmp(), profileDir: prof, procs }).join('\n');
  for (const p of [11, 12, 13, 14]) assert.match(why, new RegExp(`\\b${p}\\b`));
  assert.doesNotMatch(why, /\b15\b/);
});

test('a stale SingletonLock does not refuse, a live one does', () => {
  const prof = tmp();
  symlinkSync('host-999999999', join(prof, 'SingletonLock'));
  assert.deepEqual(busyReasons({ outDir: tmp(), profileDir: prof, procs: [] }), []);
  const prof2 = tmp();
  symlinkSync(`host-${process.pid}`, join(prof2, 'SingletonLock'));
  assert.equal(busyReasons({ outDir: tmp(), profileDir: prof2, procs: [] }).length, 1);
});

test('village names resolve through village-codes.json', () => {
  assert.deepEqual(resolveVillage(REPO, ['--name=Valetva']), { name: 'Valetva', district: '16', taluka: '08', village: '097' });
  assert.throws(() => resolveVillage(REPO, ['--name=Nowhere']));
});
