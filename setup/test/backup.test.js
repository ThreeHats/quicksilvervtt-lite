// Backup + bloat maintenance tests. Run with `npm test` (node --test).
// Env is set before requiring the compiled module so its path constants
// resolve into a throwaway data dir.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execSync } = require('node:child_process');
const { mkdtemp, mkdir, writeFile, readFile, readdir, rm } = require('node:fs/promises');
const { join } = require('node:path');
const os = require('node:os');

let ROOT, DATA, CONFIG, OUT, backup;

before(async () => {
  ROOT = await mkdtemp(join(os.tmpdir(), 'qsl-maint-'));
  DATA = join(ROOT, 'data');
  CONFIG = join(ROOT, 'foundry-config.json');
  OUT = join(ROOT, 'out');

  // Two worlds with a little content to archive and measure.
  for (const id of ['world-a', 'world-b']) {
    await mkdir(join(DATA, 'Data', 'worlds', id, 'data'), { recursive: true });
    await writeFile(join(DATA, 'Data', 'worlds', id, 'world.json'), JSON.stringify({ id }));
    await writeFile(join(DATA, 'Data', 'worlds', id, 'data', 'actors'), 'x'.repeat(4096));
  }
  await mkdir(join(DATA, 'Data', 'assets'), { recursive: true });
  await writeFile(join(DATA, 'Data', 'assets', 'big.bin'), Buffer.alloc(8192));

  await writeFile(CONFIG, JSON.stringify({
    backups: { enabled: true, retention: 2, outputDir: OUT, compression: 'gzip' },
    bloatTracking: { enabled: true, historyLength: 5 },
  }));

  process.env.FOUNDRY_DATA = DATA;
  process.env.QUICKSILVER_CONFIG = CONFIG;
  backup = require('../dist/backup.js');
});

after(async () => { await rm(ROOT, { recursive: true, force: true }); });

test('exportWorld: produces a world-a/ top-level zip (Forge/Foundry drop-in)', async () => {
  const unzipper = require('unzipper');
  const { file, bytes } = await backup.exportWorld('world-a', join(ROOT, 'exports'));
  assert.ok(bytes > 0);
  const paths = (await unzipper.Open.file(file)).files.map(f => f.path);
  assert.ok(paths.length > 0 && paths.every(p => p.startsWith('world-a/')), 'every entry under world-a/');
  assert.ok(paths.includes('world-a/world.json'));
  assert.ok(paths.includes('world-a/data/actors'));
});

test('isDue: never-run job fires at the scheduled hour, then waits a day', () => {
  const at2pm = new Date(2026, 0, 1, 14, 0, 0).getTime();
  // Never run, hour 4 already passed today → due.
  assert.equal(backup.isDue(0, 4, 1, at2pm), true);
  // Never run, hour 20 not reached yet today → not due.
  assert.equal(backup.isDue(0, 20, 1, at2pm), false);
  // Ran at 04:05 today → next run is tomorrow, not 10 minutes later.
  const ranAt = new Date(2026, 0, 1, 4, 5, 0).getTime();
  assert.equal(backup.isDue(ranAt, 4, 1, ranAt + 10 * 60 * 1000), false);
  assert.equal(backup.isDue(ranAt, 4, 1, ranAt + 25 * 60 * 60 * 1000), true);
});

test('resolveBackupWorlds: discovers every world dir when unconfigured', async () => {
  const worlds = await backup.resolveBackupWorlds({});
  assert.deepEqual(worlds.sort(), ['world-a', 'world-b']);
  assert.deepEqual(await backup.resolveBackupWorlds({ worlds: ['world-a'] }), ['world-a']);
});

test('rotate: keeps the newest N archives, deletes the rest', async () => {
  await mkdir(OUT, { recursive: true });
  for (const s of ['2020-01-01', '2020-01-02', '2020-01-03']) {
    await writeFile(join(OUT, `ring.${s}.tar.gz`), 'x');
  }
  const survivors = await backup.rotate(OUT, 'ring', 2);
  assert.deepEqual(survivors, ['ring.2020-01-02.tar.gz', 'ring.2020-01-03.tar.gz']);
  const left = (await readdir(OUT)).filter(f => f.startsWith('ring.'));
  assert.deepEqual(left.sort(), survivors);
  for (const f of left) await rm(join(OUT, f));
});

test('archiveDir: produces a readable tar.gz', async () => {
  const res = await backup.archiveDir(join(DATA, 'Data', 'worlds'), 'world-a', join(OUT, 'world-a.probe'), 'gzip');
  assert.match(res.file, /world-a\.probe\.tar\.gz$/);
  assert.ok(res.sizeBytes > 0);

  // Actually decompress the archive and confirm a known world file round-trips.
  const listing = execSync(`tar -tzf ${res.file}`, { encoding: 'utf8' });
  assert.match(listing, /world-a\/world\.json/);
  const extractDir = await mkdtemp(join(os.tmpdir(), 'qsl-probe-'));
  execSync(`tar -xzf ${res.file} -C ${extractDir}`);
  const roundTripped = JSON.parse(await readFile(join(extractDir, 'world-a', 'world.json'), 'utf8'));
  assert.equal(roundTripped.id, 'world-a');

  await rm(extractDir, { recursive: true, force: true });
  await rm(res.file);
});

test('runOnce --force: writes a contract-shaped status file with a backup run', async () => {
  await backup.runOnce(true);
  const status = JSON.parse(await readFile(backup.STATUS_PATH, 'utf8'));

  assert.equal(status.version, 1);
  assert.equal(status.generator, 'quicksilvervtt-lite');
  assert.ok(status.generatedAt);

  assert.equal(status.backups.enabled, true);
  assert.equal(status.backups.retention, 2);
  assert.equal(status.backups.lastRun.status, 'ok');
  assert.equal(status.backups.lastRun.archives.length, 2);
  for (const a of status.backups.lastRun.archives) {
    assert.equal(a.status, 'ok');
    assert.ok(a.sizeBytes > 0);
  }
  // One archive per world currently on the ring.
  assert.equal(status.backups.archives.length, 2);

  assert.equal(status.bloat.enabled, true);
  assert.ok(status.bloat.totalBytes > 0);
  assert.ok(status.bloat.directories.some(d => d.path === 'worlds'));
  assert.ok(status.bloat.worlds.some(w => w.id === 'world-a'));
});

test('baseStatus: disabled job is null, enabled job reuses existing block', () => {
  const existing = { backups: { enabled: true, history: [1] }, bloat: { enabled: true } };
  const s = backup.baseStatus({ backups: { enabled: false }, bloatTracking: { enabled: true } }, existing);
  assert.equal(s.backups, null);                  // disabled → dropped, not stale
  assert.deepEqual(s.bloat, existing.bloat);       // enabled → existing block preserved
  assert.equal(backup.baseStatus({}, null).bloat, null);
});

test('runOnce --force twice: rotation keeps retention, history grows', async () => {
  // stamp() includes milliseconds, so successive awaited runs get distinct archive names.
  await backup.runOnce(true);
  await backup.runOnce(true);
  const status = JSON.parse(await readFile(backup.STATUS_PATH, 'utf8'));

  // retention 2 per world → 2 worlds × 2 = 4 archives kept.
  assert.equal(status.backups.archives.length, 4);
  const worldAArchives = (await readdir(OUT)).filter(f => f.startsWith('world-a.'));
  assert.equal(worldAArchives.length, 2);
  assert.ok(status.backups.history.length >= 2);
  assert.ok(status.bloat.history.length >= 2);
});
