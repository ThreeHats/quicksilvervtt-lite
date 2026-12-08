// Import (bootstrap) tests. Env is set before requiring the compiled modules so
// their path constants resolve into throwaway dirs. Covers placing a world from a
// directory and a zip source, skip-if-present, idempotency, importedWorldIds,
// configFromImport, listWorlds and the core migration guard.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, rm, stat } = require('node:fs/promises');
const { join } = require('node:path');
const os = require('node:os');
const { ClassicLevel } = require('classic-level');
const { makeZip } = require('./zip');

let ROOT, DATA, IMPORT, boot, setup;

const worldJson = (id, system) => JSON.stringify({ id, title: id.toUpperCase(), system });

before(async () => {
  ROOT = await mkdtemp(join(os.tmpdir(), 'qsl-import-'));
  DATA = join(ROOT, 'data');
  IMPORT = join(ROOT, 'import');

  // Directory source: a bare world dir.
  await mkdir(join(IMPORT, 'w1', 'data'), { recursive: true });
  await writeFile(join(IMPORT, 'w1', 'world.json'), worldJson('w1', 'mygame'));
  await writeFile(join(IMPORT, 'w1', 'data', '.keep'), '');

  // Zip source: world nested under its id (the Forge export shape).
  await writeFile(join(IMPORT, 'w2.zip'), makeZip([
    { name: 'w2/world.json', data: worldJson('w2', 'mygame') },
    { name: 'w2/data/.keep', data: '' },
  ]));

  // A source whose world already exists must not be overwritten.
  await mkdir(join(IMPORT, 'dup'), { recursive: true });
  await writeFile(join(IMPORT, 'dup', 'world.json'), worldJson('existing', 'mygame'));
  await mkdir(join(DATA, 'Data', 'worlds', 'existing'), { recursive: true });
  await writeFile(join(DATA, 'Data', 'worlds', 'existing', 'world.json'), 'ORIGINAL');

  process.env.FOUNDRY_DATA = DATA;
  process.env.QUICKSILVER_IMPORT = IMPORT;
  boot = require('../dist/bootstrap.js');
  setup = require('../dist/setup.js');
});

after(async () => { await rm(ROOT, { recursive: true, force: true }); });

test('imports directory and zip sources; never overwrites an existing world', async () => {
  const r = await boot.importSources('13.351');
  assert.deepEqual(r.worlds.map(w => w.id).sort(), ['w1', 'w2']);
  assert.ok(r.skipped.includes('existing'));

  assert.equal(JSON.parse(await readFile(join(DATA, 'Data', 'worlds', 'w1', 'world.json'), 'utf8')).id, 'w1');
  assert.equal(JSON.parse(await readFile(join(DATA, 'Data', 'worlds', 'w2', 'world.json'), 'utf8')).id, 'w2');
  assert.ok((await stat(join(DATA, 'Data', 'worlds', 'w2', 'data', '.keep'))).isFile()); // zip extracted fully
  assert.equal(await readFile(join(DATA, 'Data', 'worlds', 'existing', 'world.json'), 'utf8'), 'ORIGINAL');
});

test('a second run re-imports nothing, even after a placed world is deleted (state dedup)', async () => {
  await rm(join(DATA, 'Data', 'worlds', 'w1'), { recursive: true, force: true });
  const r = await boot.importSources('13.351');
  assert.equal(r.worlds.length, 0);
  // Not re-created: skipped by the recorded source fingerprint, not the world-exists guard.
  await assert.rejects(stat(join(DATA, 'Data', 'worlds', 'w1')));
});

test('configFromImport derives worlds, the dnd5e system, and a joinable GM for imported worlds only', () => {
  const cfg = setup.configFromImport(
    [
      { id: 'rotfm', title: 'RotFM', system: 'dnd5e', source: 'x.zip' },
      { id: 'local', title: 'Local', system: 'dnd5e' },
    ],
    { major: '13', full: '13.351' },
    new Set(['rotfm']),
  );
  assert.deepEqual(cfg.worlds, [
    { id: 'rotfm', title: 'RotFM', system: 'dnd5e', users: [{ name: 'Gamemaster', provisionOnce: true }] },
    { id: 'local', title: 'Local', system: 'dnd5e' },
  ]);
  assert.equal(cfg.systems.length, 1);
  assert.match(cfg.systems[0].manifest, /dnd5e/);
  assert.equal(cfg.users, undefined);
});

test('configFromImport adds a FOUNDRY_WORLD that is not on disk, with the dnd5e system', () => {
  const version = { major: '13', full: '13.351' };
  const cfg = setup.configFromImport([{ id: 'w', title: 'W', system: 'pf2e' }], version, new Set(), 'new-world');
  assert.deepEqual(cfg.worlds.map(w => w.id), ['w', 'new-world']);
  assert.deepEqual(cfg.worlds[1], { id: 'new-world', title: 'My World', system: 'dnd5e' });
  assert.equal(cfg.systems.length, 1);
  assert.match(cfg.systems[0].manifest, /dnd5e/);

  const onDisk = setup.configFromImport([{ id: 'w', title: 'W', system: 'dnd5e' }], version, new Set(), 'w');
  assert.deepEqual(onDisk.worlds.map(w => w.id), ['w']);
  assert.equal(onDisk.systems.length, 1);

  assert.deepEqual(setup.configFromImport([{ id: 'w', title: 'W', system: 'dnd5e' }], version, new Set()).worlds.map(w => w.id), ['w']);
});

test('importedWorldIds: the union of placed worlds; a source with no worlds array counts as empty', async () => {
  const ids = await boot.importedWorldIds();
  assert.deepEqual([...ids].sort(), ['w1', 'w2']);

  const statePath = join(DATA, '.quicksilver-import-state.json');
  const saved = await readFile(statePath, 'utf8');
  try {
    const state = JSON.parse(saved);
    state.sources.partial = { at: 'x' };
    state.sources.broken = null;
    await writeFile(statePath, JSON.stringify(state));
    assert.deepEqual([...await boot.importedWorldIds()].sort(), ['w1', 'w2']);
  } finally {
    await writeFile(statePath, saved);
  }
});

test('rewriteForgeAssets: downloads Forge CDN refs into assets/forge and rewrites the DB', async () => {
  const wdir = join(ROOT, 'fw');
  const store = join(wdir, 'data', 'actors');
  await mkdir(store, { recursive: true });
  const url = 'https://assets.forge-vtt.com/abc123/tokens/goblin.webp';
  let db = new ClassicLevel(store, { valueEncoding: 'utf8' });
  await db.put('!actors!x', JSON.stringify({ _id: 'x', img: url, prototypeToken: { texture: { src: url } } }));
  await db.close();

  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, arrayBuffer: async () => new TextEncoder().encode('IMG').buffer });
  let res;
  try { res = await boot.rewriteForgeAssets(wdir, 'fw'); }
  finally { global.fetch = realFetch; }

  assert.deepEqual(res, { assets: 1, docs: 1, failed: 0 });
  db = new ClassicLevel(store, { valueEncoding: 'utf8' });
  const doc = JSON.parse(await db.get('!actors!x'));
  await db.close();
  const local = 'worlds/fw/assets/forge/abc123/tokens/goblin.webp';
  assert.equal(doc.img, local);
  assert.equal(doc.prototypeToken.texture.src, local);
  assert.ok((await stat(join(wdir, 'assets', 'forge', 'abc123', 'tokens', 'goblin.webp'))).isFile());
});

// The shape of dist/migrations.mjs in Foundry 14.371: minified functions with
// braces, then the table. The table is copied from that file.
const REAL_MIGRATIONS = 'import path from"node:path";import{DOCUMENT_OWNERSHIP_LEVELS}from"../common/constants.mjs";'
  + 'async function migrateDeleteFOW(e){const t=path.join(e.path,"data","fog.db");fs.existsSync(t)&&(global.logger.info("Deleting legacy FogExploration database."),fs.unlinkSync(t))}'
  + 'async function migrateDeleteDrawings(e){const t=path.join(e.path,"data","drawings"),i=fs.existsSync(t);i&&fs.rmSync(t,{recursive:!0})}'
  + 'export default{"0.7.3":[migrateDeleteFOW],"0.8.7":[migrateSceneDefaultPermission],9.224:[migrateChatMessages],12:[migrateDeleteDrawings]};';

async function appWithMigrations(name, text) {
  const dir = join(ROOT, name);
  await mkdir(join(dir, 'dist'), { recursive: true });
  if (text !== null) await writeFile(join(dir, 'dist', 'migrations.mjs'), text);
  return dir;
}

test('coreMigrationKeys: quoted and bare keys; a missing or unparsable file gives null', async () => {
  assert.deepEqual(await boot.coreMigrationKeys(await appWithMigrations('mig-real', REAL_MIGRATIONS)), ['0.7.3', '0.8.7', '9.224', '12']);
  assert.equal(await boot.coreMigrationKeys(await appWithMigrations('mig-none', null)), null);
  assert.equal(await boot.coreMigrationKeys(await appWithMigrations('mig-bad', 'export default migrations;\n')), null);
  assert.equal(await boot.coreMigrationKeys(await appWithMigrations('mig-empty', 'export default{};\n')), null);
});

test('skippedMigration: only a key K with from < K <= to counts', async () => {
  const real = await boot.coreMigrationKeys(await appWithMigrations('mig-real14', REAL_MIGRATIONS));
  assert.equal(boot.skippedMigration(real, '14.360', '14.371'), null);
  assert.equal(boot.skippedMigration(real, '12.331', '12.343'), null, 'the bare major key 12 is older than each build of 12');
  const keys = await boot.coreMigrationKeys(await appWithMigrations('mig-14365', REAL_MIGRATIONS.replace('12:[', '"14.365":[migrateX],12:[')));
  assert.equal(boot.skippedMigration(keys, '14.360', '14.367'), '14.365');
  assert.equal(boot.skippedMigration(keys, '14.360', '14.365'), '14.365', 'K = to counts');
  assert.equal(boot.skippedMigration(keys, '14.365', '14.367'), null, 'K = from has run');
  assert.equal(boot.skippedMigration(keys, '14.366', '14.367'), null);
});

test('listWorlds: the .partial and .old dirs of an interrupted copy are not worlds', async () => {
  for (const name of ['w9.partial', 'w9.old']) {
    await mkdir(join(DATA, 'Data', 'worlds', name), { recursive: true });
    await writeFile(join(DATA, 'Data', 'worlds', name, 'world.json'), worldJson('w9', 'mygame'));
  }
  try {
    const ids = (await boot.listWorlds()).map(w => w.id);
    assert.ok(ids.includes('w2'));
    assert.ok(!ids.some(id => id.startsWith('w9')), ids.join(','));
  } finally {
    for (const name of ['w9.partial', 'w9.old']) await rm(join(DATA, 'Data', 'worlds', name), { recursive: true, force: true });
  }
});
