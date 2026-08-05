// Storage-maintenance tests: mirror backups, zstd archives, disk reporting,
// and duplicate-artwork detection. Run with `npm test` (node --test). Env is
// set before requiring the compiled module so its path constants resolve into
// a throwaway data dir.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execSync } = require('node:child_process');
const { mkdtemp, mkdir, writeFile, readFile, readdir, stat, rm } = require('node:fs/promises');
const { join } = require('node:path');
const os = require('node:os');

let ROOT, DATA, CONFIG, OUT, backup;
const has = bin => { try { execSync(`command -v ${bin}`); return true; } catch { return false; } };

before(async () => {
  ROOT = await mkdtemp(join(os.tmpdir(), 'qsl-storage-'));
  DATA = join(ROOT, 'data');
  CONFIG = join(ROOT, 'foundry-config.json');
  OUT = join(ROOT, 'out');
  await mkdir(OUT, { recursive: true }); // runBackup mkdirs this itself; direct archiveDir/mirrorDir calls don't

  // One world with duplicate uploaded art (same 100 KB twice) plus a unique
  // file of the same size, and a LevelDB-style store that must be skipped.
  const artDir = join(DATA, 'Data', 'worlds', 'w1', 'art');
  await mkdir(artDir, { recursive: true });
  const token = Buffer.alloc(100000, 7);
  await writeFile(join(artDir, 'token.png'), token);
  await writeFile(join(artDir, 'token-copy.png'), token);          // byte-identical dup
  await writeFile(join(artDir, 'other.png'), Buffer.alloc(100000, 9)); // same size, different bytes
  await writeFile(join(artDir, 'tiny.png'), Buffer.alloc(200, 7));  // below the dup floor

  const dbDir = join(DATA, 'Data', 'worlds', 'w1', 'data', 'actors');
  await mkdir(dbDir, { recursive: true });
  await writeFile(join(dbDir, 'CURRENT'), 'MANIFEST-000001\n');
  await writeFile(join(dbDir, '000001.log'), Buffer.alloc(100000, 7)); // dup bytes, but in a DB

  await writeFile(CONFIG, JSON.stringify({
    backups: { enabled: true, mode: 'mirror', retention: 2, outputDir: OUT, worlds: ['*'] },
    bloatTracking: {
      enabled: true,
      minFreeBytes: Number.MAX_SAFE_INTEGER, // guarantee the low-space branch fires
      duplicateMinBytes: 50000,
    },
  }));

  process.env.FOUNDRY_DATA = DATA;
  process.env.QUICKSILVER_CONFIG = CONFIG;
  backup = require('../dist/backup.js');
});

after(async () => { await rm(ROOT, { recursive: true, force: true }); });

test('findDuplicates: byte-identical files, size-collisions and DB stores excluded', async () => {
  const worldsDir = join(DATA, 'Data', 'worlds');
  const res = await backup.findDuplicates([worldsDir], 50000);
  assert.equal(res.groups, 1);            // only token.png / token-copy.png
  assert.equal(res.wastedBytes, 100000);  // one redundant copy
  assert.equal(res.top[0].count, 2);
  assert.equal(res.top[0].sizeBytes, 100000);
  // The byte-identical file inside the LevelDB store (has a CURRENT sibling) is
  // skipped — only the two art files remain (a count of 2, not 3).
  assert.ok(res.top[0].paths.every(p => p.endsWith('.png')));
});

test('findDuplicates: respects the minimum-size floor', async () => {
  const artDir = join(DATA, 'Data', 'worlds', 'w1', 'art');
  const res = await backup.findDuplicates([artDir], 200001);
  assert.equal(res.groups, 0);
});

test('diskUsage: reports the volume totals', async () => {
  const disk = await backup.diskUsage(DATA);
  assert.ok(disk, 'statfs should be available on the test host');
  assert.ok(disk.totalBytes > 0);
  assert.ok(disk.freeBytes > 0);
  assert.ok(disk.usedPercent >= 0 && disk.usedPercent <= 100);
});

test('archiveDir: zstd path produces a readable tar.zst', { skip: !has('zstd') }, async () => {
  const res = await backup.archiveDir(join(DATA, 'Data', 'worlds'), 'w1', join(OUT, 'w1.zprobe'), 'zstd');
  assert.match(res.file, /w1\.zprobe\.tar\.zst$/);
  assert.ok(res.sizeBytes > 0);

  // Actually decompress the archive and confirm a known world file round-trips.
  const listing = execSync(`zstd -dc ${res.file} | tar -tf -`, { encoding: 'utf8' });
  assert.match(listing, /w1\/art\/token\.png/);
  const extractDir = await mkdtemp(join(os.tmpdir(), 'qsl-zprobe-'));
  execSync(`zstd -dc ${res.file} | tar -xf - -C ${extractDir}`);
  const roundTripped = await readFile(join(extractDir, 'w1', 'art', 'token.png'));
  assert.equal(roundTripped.length, 100000);
  assert.ok(roundTripped.every(b => b === 7));

  await rm(extractDir, { recursive: true, force: true });
  await rm(res.file);
});

test('mirrorDir: snapshots a tree; second snapshot hardlinks unchanged files', async () => {
  const parent = join(ROOT, 'src');
  await mkdir(join(parent, 'world'), { recursive: true });
  await writeFile(join(parent, 'world', 'a.bin'), Buffer.alloc(2048, 1));

  const dest1 = join(OUT, 'mirror.2026-01-01_00-00-00-000Z');
  const r1 = await backup.mirrorDir(parent, 'world', dest1, null);
  assert.ok(r1.sizeBytes > 0);
  assert.equal((await readFile(join(dest1, 'a.bin'))).length, 2048);

  const dest2 = join(OUT, 'mirror.2026-01-02_00-00-00-000Z');
  await backup.mirrorDir(parent, 'world', dest2, dest1);
  assert.equal((await readFile(join(dest2, 'a.bin'))).length, 2048);
  if (has('rsync')) {
    const [s1, s2] = await Promise.all([stat(join(dest1, 'a.bin')), stat(join(dest2, 'a.bin'))]);
    assert.equal(s1.ino, s2.ino, 'unchanged file should be hardlinked into the new snapshot');
  }
  await rm(dest1, { recursive: true });
  await rm(dest2, { recursive: true });
});

test('runOnce --force: mirror backup + storage report land in the status file', async () => {
  await backup.runOnce(true);
  const status = JSON.parse(await readFile(backup.STATUS_PATH, 'utf8'));

  assert.equal(status.backups.mode, 'mirror');
  assert.equal(status.backups.lastRun.status, 'ok');
  // The world was mirrored into a timestamped snapshot directory under OUT.
  const snaps = (await readdir(OUT, { withFileTypes: true }))
    .filter(e => e.isDirectory() && e.name.startsWith('w1.'));
  assert.equal(snaps.length, 1);
  assert.ok(status.backups.archives.some(a => a.world === 'w1' && a.sizeBytes > 0));

  assert.ok(status.bloat.disk, 'disk usage recorded');
  assert.ok(status.bloat.disk.totalBytes > 0);
  assert.equal(status.bloat.lowSpace, true);
  assert.equal(status.bloat.duplicates.scanned, true);
  assert.ok(status.bloat.duplicates.groups >= 1);
  assert.ok(status.bloat.duplicates.wastedBytes >= 100000);
});
