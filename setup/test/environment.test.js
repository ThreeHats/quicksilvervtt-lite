// Full-environment import: reconcile version rules + copying systems/modules from
// a source install.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, stat, lstat, rm, symlink, chmod } = require('node:fs/promises');
const { join } = require('node:path');
const os = require('node:os');

let ROOT, DATA, IMPORT, boot;
const TARGET = '13.351';

const pkgJson = (id, version, min) => JSON.stringify({ id, title: id, version, compatibility: { minimum: min } });
const worldJson = (id, system, core) => JSON.stringify({ id, title: id, system, coreVersion: core });
const pathExists = p => stat(p).then(() => true, () => false);

before(async () => {
  ROOT = await mkdtemp(join(os.tmpdir(), 'qsl-env-'));
  DATA = join(ROOT, 'data');
  IMPORT = join(ROOT, 'import');

  // A full install source: a system, a module, and a world.
  const inst = join(IMPORT, 'install', 'Data');
  await mkdir(join(inst, 'systems', 'mysys'), { recursive: true });
  await writeFile(join(inst, 'systems', 'mysys', 'system.json'), pkgJson('mysys', '1.0.0', '13'));
  await mkdir(join(inst, 'modules', 'mymod'), { recursive: true });
  await writeFile(join(inst, 'modules', 'mymod', 'module.json'), pkgJson('mymod', '2.0.0', '13'));
  await mkdir(join(inst, 'worlds', 'impworld', 'data'), { recursive: true });
  await writeFile(join(inst, 'worlds', 'impworld', 'world.json'), worldJson('impworld', 'mysys', '13.300'));
  await writeFile(join(inst, 'worlds', 'impworld', 'data', '.keep'), '');
  // Loose Data entries (uploads etc.) ride along with a full install.
  await mkdir(join(inst, 'uploads'), { recursive: true });
  await writeFile(join(inst, 'uploads', 'token.png'), 'png');
  await writeFile(join(inst, 'banner.jpg'), 'from-source');

  process.env.FOUNDRY_DATA = DATA;
  process.env.QUICKSILVER_IMPORT = IMPORT;
  process.env.QUICKSILVER_KEEP_REMOTE_ASSETS = '1';
  boot = require('../dist/bootstrap.js');
});

after(async () => { await rm(ROOT, { recursive: true, force: true }); });

test('reconcileIssues: compatible, downgrade, wrong major, module-too-new', () => {
  assert.deepEqual(boot.reconcileIssues([{ id: 'w', coreVersion: '13.346' }], [], TARGET), []); // upgrade ok
  assert.equal(boot.reconcileIssues([{ id: 'w', coreVersion: '13.999' }], [], TARGET).length, 1); // downgrade
  assert.match(boot.reconcileIssues([{ id: 'w', coreVersion: '12.343' }], [], TARGET)[0], /separate v12 instance/);
  assert.equal(boot.reconcileIssues([], [{ kind: 'module', id: 'x', version: '1', minimum: '14', dir: '' }], TARGET).length, 1);
  assert.equal(boot.reconcileIssues([], [{ kind: 'module', id: 'y', version: '1', minimum: '13.400', dir: '' }], TARGET).length, 1); // newer build, same major
  assert.deepEqual(boot.reconcileIssues([], [{ kind: 'module', id: 'x', version: '1', minimum: '13.341', dir: '' }], TARGET), []); // real dnd5e minimum, ok
});

test('full install: copies systems + modules (take-highest) and imports the world', async () => {
  // Pre-install an older mymod so the copy exercises the take-highest upgrade,
  // and a banner.jpg so extras don't overwrite existing entries.
  await mkdir(join(DATA, 'Data', 'modules', 'mymod'), { recursive: true });
  await writeFile(join(DATA, 'Data', 'modules', 'mymod', 'module.json'), pkgJson('mymod', '1.0.0', '13'));
  await writeFile(join(DATA, 'Data', 'banner.jpg'), 'pre-existing');

  const r = await boot.importSources(TARGET);
  assert.deepEqual(r.worlds.map(w => w.id), ['impworld']);

  assert.ok((await stat(join(DATA, 'Data', 'systems', 'mysys', 'system.json'))).isFile());
  const mod = JSON.parse(await readFile(join(DATA, 'Data', 'modules', 'mymod', 'module.json'), 'utf8'));
  assert.equal(mod.version, '2.0.0', 'take-highest upgraded mymod 1.0.0 -> 2.0.0');
  // The upgrade swaps through .old rather than deleting the live copy, so a
  // failed rename cannot destroy an installed package. Neither scratch dir may
  // survive the swap: Foundry scans every dir under modules/ and systems/.
  for (const scratch of ['mymod.old', 'mymod.partial']) {
    assert.equal(await pathExists(join(DATA, 'Data', 'modules', scratch)), false, `${scratch} cleaned up after the upgrade`);
  }
  const impPath = join(DATA, 'Data', 'worlds', 'impworld', 'world.json');
  assert.equal(JSON.parse(await readFile(impPath, 'utf8')).coreVersion, '13.300', 'the import itself does not stamp');
  await boot.stampWorlds(TARGET, await boot.importedWorldIds(), []);
  const impwj = JSON.parse(await readFile(impPath, 'utf8'));
  assert.equal(impwj.coreVersion, TARGET, 'imported world coreVersion stamped to target');
  assert.equal(impwj.compatibility.verified, TARGET, 'compatibility.verified stamped to target');

  assert.equal(await readFile(join(DATA, 'Data', 'uploads', 'token.png'), 'utf8'), 'png', 'loose Data dir copied');
  assert.equal(await readFile(join(DATA, 'Data', 'banner.jpg'), 'utf8'), 'pre-existing', 'existing entry not overwritten');
});

test('incompatible source fails the import (fatal)', async () => {
  const bad = join(IMPORT, 'badsrc', 'Data', 'worlds', 'badworld');
  await mkdir(join(bad, 'data'), { recursive: true });
  await writeFile(join(bad, 'world.json'), worldJson('badworld', 'mysys', '13.999')); // newer build than target
  await assert.rejects(boot.importSources(TARGET), /incompatible|downgrade/i);
  await rm(join(IMPORT, 'badsrc'), { recursive: true, force: true });
});

test('bare world source (a Forge export) is reconciled and stamped', async () => {
  const forge = join(IMPORT, 'forge', 'forgeworld');
  await mkdir(join(forge, 'data'), { recursive: true });
  await writeFile(join(forge, 'world.json'), worldJson('forgeworld', 'mysys', '13.310'));
  await writeFile(join(forge, 'data', '.keep'), '');

  const r = await boot.importSources(TARGET);
  assert.ok(r.worlds.some(w => w.id === 'forgeworld'), 'bare world imported');
  await boot.stampWorlds(TARGET, await boot.importedWorldIds(), []);
  const wj = JSON.parse(await readFile(join(DATA, 'Data', 'worlds', 'forgeworld', 'world.json'), 'utf8'));
  assert.equal(wj.coreVersion, TARGET, 'bare world coreVersion stamped to target');
  assert.equal(wj.compatibility.verified, TARGET, 'compatibility.verified stamped');
});

test('a bare world needing a newer build fails the boot', async () => {
  const bad = join(IMPORT, 'forgebad', 'newworld');
  await mkdir(join(bad, 'data'), { recursive: true });
  await writeFile(join(bad, 'world.json'), worldJson('newworld', 'mysys', '13.999'));
  await assert.rejects(boot.importSources(TARGET), /incompatible|downgrade/i);
  await rm(join(IMPORT, 'forgebad'), { recursive: true, force: true });
});

test('a package with a path-escaping id is skipped', async () => {
  const bad = join(IMPORT, 'trav', 'Data');
  await mkdir(join(bad, 'modules', 'innocent'), { recursive: true });
  await writeFile(join(bad, 'modules', 'innocent', 'module.json'), pkgJson('..', '9.9.9', '13'));
  await boot.importSources(TARGET);
  assert.ok((await stat(join(DATA, 'Data', 'worlds', 'impworld', 'world.json'))).isFile(), 'Data/ intact');
  assert.equal(await stat(join(DATA, 'Data', 'module.json')).catch(() => null), null, 'nothing escaped modules/');
});

test('a world.json id of `.` or `..` falls back to the directory name', async () => {
  for (const [dir, id] of [['dotdotworld', '..'], ['dotworld', '.']]) {
    const src = join(IMPORT, `${dir}src`, dir);
    await mkdir(join(src, 'data'), { recursive: true });
    await writeFile(join(src, 'world.json'), worldJson(id, 'mysys', '13.300'));
  }
  const r = await boot.importSources(TARGET);
  assert.ok(r.worlds.some(w => w.id === 'dotdotworld'), 'placed under its directory name');
  assert.ok(r.worlds.some(w => w.id === 'dotworld'), 'placed under its directory name');
  assert.ok((await stat(join(DATA, 'Data', 'worlds', 'dotdotworld', 'world.json'))).isFile());
  assert.ok((await stat(join(DATA, 'Data', 'worlds', 'dotworld', 'world.json'))).isFile());
  assert.equal(await pathExists(join(DATA, 'Data', 'world.json')), false, 'nothing landed in Data/');
  assert.equal(await pathExists(join(DATA, 'Data', 'worlds', 'world.json')), false, 'nothing landed in worlds/');
});

test('a second source merges its extras beside the first', async () => {
  const src = join(IMPORT, 'extras2', 'Data');
  await mkdir(join(src, 'uploads'), { recursive: true });
  await mkdir(join(src, 'modules'), { recursive: true }); // marks it a full install
  await writeFile(join(src, 'uploads', 'second.png'), 'png2');
  await boot.importSources(TARGET);
  assert.equal(await readFile(join(DATA, 'Data', 'uploads', 'token.png'), 'utf8'), 'png');
  assert.equal(await readFile(join(DATA, 'Data', 'uploads', 'second.png'), 'utf8'), 'png2');
});

test('a symlinked package dir is followed to its checkout', async () => {
  const checkout = join(ROOT, 'checkout-sys');
  await mkdir(checkout, { recursive: true });
  await writeFile(join(checkout, 'system.json'), pkgJson('linked', '2.0.0', '13'));
  const src = join(IMPORT, 'linksrc', 'Data');
  await mkdir(join(src, 'systems'), { recursive: true });
  await symlink(checkout, join(src, 'systems', 'linked'));
  await boot.importSources(TARGET);
  const j = JSON.parse(await readFile(join(DATA, 'Data', 'systems', 'linked', 'system.json'), 'utf8'));
  assert.equal(j.version, '2.0.0');
});

test('broken symlinks inside a package do not cost the source its worlds', async () => {
  const src = join(IMPORT, 'devsrc', 'Data');
  await mkdir(join(src, 'modules', 'devmod'), { recursive: true });
  await writeFile(join(src, 'modules', 'devmod', 'module.json'), pkgJson('devmod', '1.0.0', '13'));
  await symlink('/nowhere/at/all', join(src, 'modules', 'devmod', 'broken'));
  await mkdir(join(src, 'worlds', 'devworld', 'data'), { recursive: true });
  await writeFile(join(src, 'worlds', 'devworld', 'world.json'), worldJson('devworld', 'mysys', '13.300'));
  const r = await boot.importSources(TARGET);
  assert.ok(r.worlds.some(w => w.id === 'devworld'), 'world imported despite the broken link');
  assert.ok((await stat(join(DATA, 'Data', 'modules', 'devmod', 'module.json'))).isFile(), 'module copied');
});

const importState = async () => JSON.parse(await readFile(join(DATA, '.quicksilver-import-state.json'), 'utf8')).sources;
const stateEntry = async name => Object.entries(await importState()).find(([fp]) => fp.startsWith(`${name}:`))?.[1];

test('a world of an older major fails the boot', async () => {
  const old = join(IMPORT, 'v12src', 'v12world');
  await mkdir(join(old, 'data'), { recursive: true });
  await writeFile(join(old, 'world.json'), worldJson('v12world', 'mysys', '12.343'));
  await assert.rejects(boot.importSources(TARGET), /separate v12 instance/);
  await rm(join(IMPORT, 'v12src'), { recursive: true, force: true });
});

test('a package that failed to copy is copied again on the next boot', async () => {
  const src = join(IMPORT, 'retrysrc', 'Data');
  await mkdir(join(src, 'systems', 'retrysys'), { recursive: true });
  await writeFile(join(src, 'systems', 'retrysys', 'system.json'), pkgJson('retrysys', '1.0.0', '13'));
  await mkdir(join(src, 'worlds', 'retryworld', 'data'), { recursive: true });
  await writeFile(join(src, 'worlds', 'retryworld', 'world.json'), worldJson('retryworld', 'retrysys', '13.300'));
  const systems = join(DATA, 'Data', 'systems');
  await chmod(systems, 0o555);
  try {
    const r = await boot.importSources(TARGET);
    assert.ok(r.worlds.some(w => w.id === 'retryworld'), 'the world is placed although the system did not copy');
  } finally {
    await chmod(systems, 0o755);
  }
  const first = await stateEntry('retrysrc');
  assert.deepEqual(first.worlds, ['retryworld']);
  assert.equal(first.retry, true);
  assert.equal(await pathExists(join(systems, 'retrysys')), false);

  const r2 = await boot.importSources(TARGET);
  assert.ok(r2.skipped.includes('retryworld'), 'the world is already on disk');
  assert.ok((await stat(join(systems, 'retrysys', 'system.json'))).isFile(), 'the system is copied on the retry');
  const entry = await stateEntry('retrysrc');
  assert.deepEqual(entry.worlds, ['retryworld'], 'the retried source keeps the ids of its first run');
  assert.equal(entry.retry, undefined, 'the entry is final');
  assert.ok((await boot.importedWorldIds()).has('retryworld'));
});

test('a broken world fails its source, which runs again; the other worlds stay in the import record', async () => {
  const src = join(IMPORT, 'throwsrc');
  await mkdir(join(src, 'firstworld', 'data'), { recursive: true });
  await writeFile(join(src, 'firstworld', 'world.json'), worldJson('firstworld', 'mysys', '13.300'));
  await mkdir(join(src, 'worlds', 'brokenworld'), { recursive: true });
  await writeFile(join(src, 'worlds', 'brokenworld', 'world.json'), '{ not json');
  const r = await boot.importSources(TARGET);
  assert.ok(r.worlds.some(w => w.id === 'firstworld'));
  assert.deepEqual(r.failed.map(f => f.source), ['throwsrc']);
  assert.match(r.failed[0].error, /brokenworld/);
  const entry = await stateEntry('throwsrc');
  assert.deepEqual(entry.worlds, ['firstworld']);
  assert.equal(entry.retry, true);
  assert.ok((await boot.importedWorldIds()).has('firstworld'));

  const r2 = await boot.importSources(TARGET);
  assert.deepEqual(r2.failed.map(f => f.source), ['throwsrc'], 'the source runs again');
  assert.ok(r2.skipped.includes('firstworld'));
  assert.deepEqual((await stateEntry('throwsrc')).worlds, ['firstworld']);
  await rm(src, { recursive: true, force: true });
});

const fingerprintOf = async path => { const s = await stat(path); return `${path.split('/').pop()}:${s.size}:${Math.round(s.mtimeMs)}`; };

test('a world placed by an interrupted import is completed on the next boot', async () => {
  const src = join(IMPORT, 'cutsrc', 'cutworld');
  await mkdir(join(src, 'data'), { recursive: true });
  await writeFile(join(src, 'world.json'), worldJson('cut world', 'mysys', '13.300'));
  const fp = await fingerprintOf(join(IMPORT, 'cutsrc'));
  // The state of a boot that stopped after the rename and before saveState.
  const dest = join(DATA, 'Data', 'worlds', 'cutworld');
  await mkdir(join(dest, 'data'), { recursive: true });
  await writeFile(join(dest, 'world.json'), worldJson('cut world', 'mysys', '13.300'));
  await writeFile(join(dest, '.quicksilver-import'), fp);
  // A marker of another source does not claim a world.
  const other = join(IMPORT, 'othersrc', 'otherworld');
  await mkdir(other, { recursive: true });
  await writeFile(join(other, 'world.json'), worldJson('otherworld', 'mysys', '13.300'));
  await mkdir(join(DATA, 'Data', 'worlds', 'otherworld'), { recursive: true });
  await writeFile(join(DATA, 'Data', 'worlds', 'otherworld', '.quicksilver-import'), 'x.zip:1:1');

  const r = await boot.importSources(TARGET);
  assert.ok(r.worlds.some(w => w.id === 'cutworld'), 'counted as placed by this import');
  assert.ok(r.skipped.includes('otherworld'));
  assert.equal(JSON.parse(await readFile(join(dest, 'world.json'), 'utf8')).id, 'cutworld', 'the id is written');
  assert.equal(await pathExists(join(dest, '.quicksilver-import')), false, 'the marker goes with the saved state');
  const ids = await boot.importedWorldIds();
  assert.ok(ids.has('cutworld'));
  assert.ok(!ids.has('otherworld'));
});

test('a world already on disk is not reconciled, because it is not placed', async () => {
  const src = join(IMPORT, 'newersrc', 'impworld');
  await mkdir(join(src, 'data'), { recursive: true });
  await writeFile(join(src, 'world.json'), worldJson('impworld', 'mysys', '13.999'));
  const r = await boot.importSources(TARGET);
  assert.ok(r.skipped.includes('impworld'));
  assert.equal(r.failed.length, 0);
});

test('a symlink in a copied world or package lands as a file only when its target is a file inside the source', async () => {
  const outside = join(ROOT, 'outside-world-secret.json');
  await writeFile(outside, 'secret');
  const src = join(IMPORT, 'linkworlds', 'Data');
  const wdir = join(src, 'worlds', 'linkworld');
  const mdir = join(src, 'modules', 'linkmod');
  await mkdir(join(wdir, 'data'), { recursive: true });
  await mkdir(mdir, { recursive: true });
  await mkdir(join(src, 'shared'), { recursive: true });
  await writeFile(join(src, 'shared', 'map.webp'), 'map');
  await writeFile(join(wdir, 'world.json'), worldJson('linkworld', 'mysys', '13.300'));
  await writeFile(join(mdir, 'module.json'), pkgJson('linkmod', '1.0.0', '13'));
  for (const dir of [wdir, mdir]) {
    await symlink('../../shared/map.webp', join(dir, 'map.webp'));
    await symlink(outside, join(dir, 'outside.json'));
  }
  await boot.importSources(TARGET);
  for (const dir of [join(DATA, 'Data', 'worlds', 'linkworld'), join(DATA, 'Data', 'modules', 'linkmod')]) {
    assert.ok((await lstat(join(dir, 'map.webp'))).isFile(), `${dir}: a regular file, not a link`);
    assert.equal(await readFile(join(dir, 'map.webp'), 'utf8'), 'map');
    assert.equal(await lstat(join(dir, 'outside.json')).then(() => true, () => false), false, `${dir}: outside link skipped`);
  }
});

test('a symlink in Data/ lands as a file only when its target is a file inside the source', async () => {
  const outside = join(ROOT, 'outside-secret.json');
  await writeFile(outside, 'secret');
  const src = join(IMPORT, 'linkextras', 'Data');
  const assets = join(src, 'linkassets');
  await mkdir(join(assets, 'sub'), { recursive: true });
  await mkdir(join(src, 'modules'), { recursive: true });
  await writeFile(join(assets, 'real.txt'), 'real');
  await symlink('real.txt', join(assets, 'relative.txt'));
  await symlink(outside, join(assets, 'outside.json'));
  await symlink('sub', join(assets, 'dirlink'));
  await symlink('missing.txt', join(assets, 'dangling.txt'));
  await boot.importSources(TARGET);
  const dest = join(DATA, 'Data', 'linkassets');
  assert.ok((await lstat(join(dest, 'relative.txt'))).isFile(), 'a regular file, not a link');
  assert.equal(await readFile(join(dest, 'relative.txt'), 'utf8'), 'real');
  for (const name of ['outside.json', 'dirlink', 'dangling.txt']) {
    assert.equal(await lstat(join(dest, name)).then(() => true, () => false), false, `${name} skipped`);
  }
});

test('stampWorlds bumps only the listed worlds', async () => {
  const dir = join(DATA, 'Data', 'worlds', 'oldworld');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'world.json'), worldJson('oldworld', 'mysys', '13.290'));
  await boot.stampWorlds(TARGET, await boot.importedWorldIds(), []);
  assert.equal(JSON.parse(await readFile(join(dir, 'world.json'), 'utf8')).coreVersion, '13.290', 'a world made in the Foundry UI keeps its version');
  await boot.stampWorlds(TARGET, new Set(['oldworld']), []);
  assert.equal(JSON.parse(await readFile(join(dir, 'world.json'), 'utf8')).coreVersion, TARGET);
});
