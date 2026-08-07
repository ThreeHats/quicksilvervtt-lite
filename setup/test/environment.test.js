// Full-environment import: reconcile version rules + copying systems/modules from
// a source install.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, stat, rm, symlink } = require('node:fs/promises');
const { join } = require('node:path');
const os = require('node:os');

let ROOT, DATA, IMPORT, boot;
const TARGET = '13.351';

const pkgJson = (id, version, min) => JSON.stringify({ id, title: id, version, compatibility: { minimum: min } });
const worldJson = (id, system, core) => JSON.stringify({ id, title: id, system, coreVersion: core });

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
  const impwj = JSON.parse(await readFile(join(DATA, 'Data', 'worlds', 'impworld', 'world.json'), 'utf8'));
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

test('an unstamped world on disk is bumped on the next run', async () => {
  const dir = join(DATA, 'Data', 'worlds', 'oldworld');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'world.json'), worldJson('oldworld', 'mysys', '13.290'));
  await boot.importSources(TARGET);
  const wj = JSON.parse(await readFile(join(dir, 'world.json'), 'utf8'));
  assert.equal(wj.coreVersion, TARGET);
});
