// Shared by run-village-oldnew.mjs and run-village-mutations.mjs: arguments, the village-codes
// catalogue, the single-profile guard, atomic state writes and the --mock site.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, renameSync, readlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, basename } from 'node:path';

export const arg = (k, d, argv = process.argv) => { const v = argv.find((a) => a.startsWith(`--${k}=`)); return v ? v.slice(k.length + 3) : d; };
export const flag = (k, argv = process.argv) => argv.includes(`--${k}`);
export const ts = () => new Date().toISOString();

export function writeJsonAtomic(p, obj) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p + '.tmp', JSON.stringify(obj, null, 1));
  renameSync(p + '.tmp', p);
}

/** --name=<Village> resolved through data/catalog/village-codes.json; explicit codes win. */
export function resolveVillage(root, argv = process.argv) {
  const name = arg('name', 'Bhalej', argv);
  let codes = {};
  try {
    const j = JSON.parse(readFileSync(join(root, 'data/catalog/village-codes.json'), 'utf8'));
    codes = j.villages.find((v) => v.name === name)?.codes || {};
  } catch { /* no catalogue */ }
  const v = { name, district: arg('district', codes.district, argv), taluka: arg('taluka', codes.taluka, argv), village: arg('village', codes.village, argv) };
  if (!v.district || !v.taluka || !v.village) throw new Error(`no codes for ${name}: add it to data/catalog/village-codes.json or pass --district= --taluka= --village=`);
  return v;
}

// ---------------------------------------------------------------- the single-profile guard
const RUNNERS = /^(village-loop\.sh|village-watchdog\.sh|run-village-anyror\.mjs|run-anyror-auto\.mjs|run-bhalej-full\.mjs|fetch-deeds\.mjs|run-village-oldnew\.mjs|run-village-mutations\.mjs|land\.mjs)$/;

export function procList() {
  const out = [];
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try { out.push({ pid: +d, argv: readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0').filter(Boolean) }); } catch { /* gone */ }
  }
  return out;
}
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/**
 * Why this runner must not start now. Empty list = safe. Checks:
 *   a held output/_village-state/*.loop.lock (flock -n), a live loop / watchdog / AnyRoR runner
 *   (the watchdog starts AnyRoR loops on its own), and a Chrome on the profile (its argv or the
 *   profile's SingletonLock pid).
 */
export function busyReasons({ outDir, profileDir, selfPid = process.pid, procs = procList() }) {
  const why = [];
  const st = join(outDir, '_village-state');
  if (existsSync(st)) for (const f of readdirSync(st).filter((x) => x.endsWith('.loop.lock'))) {
    const r = spawnSync('flock', ['-n', '-E', '99', join(st, f), 'true']);
    if (r.status === 99) why.push(`loop lock held: ${f}`);
  }
  for (const p of procs) {
    if (p.pid === selfPid || p.pid === process.ppid) continue;
    const exe = basename(p.argv[0] || '');
    if (/^(node|bash|sh)$/.test(exe) && p.argv.slice(1).some((a) => !a.startsWith('-') && RUNNERS.test(basename(a)))) {
      why.push(`process ${p.pid}: ${p.argv.slice(0, 3).join(' ')}`);
    }
    if (profileDir && p.argv.some((a) => a === `--user-data-dir=${profileDir}`)) why.push(`chrome ${p.pid} on ${basename(profileDir)}`);
  }
  if (profileDir) {
    try {
      const pid = +readlinkSync(join(profileDir, 'SingletonLock')).split('-').pop();
      if (pid && pidAlive(pid)) why.push(`profile SingletonLock held by pid ${pid}`);
    } catch { /* no lock */ }
  }
  return [...new Set(why)];
}

// ---------------------------------------------------------------- --mock site
/**
 * Drives a runner from saved pages instead of the network. Directory layout:
 *   form.html                 the form after record type -> district -> taluka -> village
 *   result-<key>.html         the page after Get Record Detail for that target
 *   result-<key>.p<N>.html    grid page N of that result
 *   result-<key>.dialog.txt   instead of a result: the alert the site raised (an answer)
 * <key> is the target key with every char outside [A-Za-z0-9_-] replaced by "_".
 */
export function mockSite(dir) {
  const k = (key) => String(key).replace(/[^A-Za-z0-9_-]/g, '_');
  const read = (f) => readFileSync(join(dir, f), 'utf8');
  return {
    mock: true,
    async open() { return read('form.html'); },
    async submit(key) {
      if (existsSync(join(dir, `result-${k(key)}.html`))) return { kind: 'result', html: read(`result-${k(key)}.html`) };
      if (existsSync(join(dir, `result-${k(key)}.dialog.txt`))) return { kind: 'answered', dialog: read(`result-${k(key)}.dialog.txt`).trim() };
      return { kind: 'answered', dialog: '(mock) no saved result' };
    },
    async page(key, _target, n) {
      const f = `result-${k(key)}.p${n}.html`;
      if (!existsSync(join(dir, f))) throw new Error(`mock: missing ${f}`);
      return read(f);
    },
    async pause() {},
    async close() {},
  };
}
