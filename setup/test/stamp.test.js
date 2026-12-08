// World stamp at boot. Only the worlds that lite manages get the running build.
// These are the imported worlds, the worlds in the config file, FOUNDRY_WORLD,
// and the default world of a boot without a config. A world that a stamp would
// move past a core migration keeps its version and fails the `stamp` step.
// `pnpm test`.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, rename, rm } = require('node:fs/promises');
const { join } = require('node:path');
const os = require('node:os');

let ROOT, DATA, APP_DIR, CONFIG, setup;
const TARGET = '13.351';
const OLD = '13.300';
const MIGRATIONS = 'export default{"0.7.3":[migrateDeleteFOW],"0.8.7":[migrateSceneDefaultPermission],9.224:[migrateChatMessages],12:[migrateDeleteDrawings]};\n';

const worldPath = id => join(DATA, 'Data', 'worlds', id, 'world.json');
const coreOf = async id => JSON.parse(await readFile(worldPath(id), 'utf8')).coreVersion;

async function setWorlds(core) {
  for (const id of ['cfg', 'envw', 'imported', 'ui']) {
    await mkdir(join(DATA, 'Data', 'worlds', id, 'data'), { recursive: true });
    await writeFile(worldPath(id), JSON.stringify({ id, title: id, system: 'mygame', coreVersion: core }));
  }
}

async function bootWith(migrations, core = OLD) {
  const path = join(APP_DIR, 'dist', 'migrations.mjs');
  await rm(path, { force: true });
  if (migrations !== null) await writeFile(path, migrations);
  await setWorlds(core);
  process.env.FOUNDRY_WORLD = 'envw';
  try { return await setup.main(); }
  finally { delete process.env.FOUNDRY_WORLD; }
}

before(async () => {
  ROOT = await mkdtemp(join(os.tmpdir(), 'qsl-stamp-'));
  DATA = join(ROOT, 'data');
  APP_DIR = join(ROOT, 'app');
  await mkdir(join(APP_DIR, 'dist'), { recursive: true });
  await writeFile(join(APP_DIR, 'package.json'), JSON.stringify({ release: { generation: 13, build: 351 } }));
  const config = CONFIG = join(ROOT, 'foundry-config.json');
  await writeFile(config, JSON.stringify({ world: { id: 'cfg' } }));
  await mkdir(DATA, { recursive: true });
  await writeFile(join(DATA, '.quicksilver-import-state.json'), JSON.stringify({
    sources: { 'a.zip:1:1': { at: '2026-01-01T00:00:00.000Z', worlds: ['imported'] } },
  }));

  delete process.env.FOUNDRY_LICENSE_KEY;
  process.env.FOUNDRY_DATA = DATA;
  process.env.QUICKSILVER_CONFIG = config;
  process.env.QUICKSILVER_IMPORT = join(ROOT, 'no-import');
  process.env.FOUNDRY_APP_DIR = APP_DIR;
  setup = require('../dist/setup.js');
});

after(async () => { await rm(ROOT, { recursive: true, force: true }); });

test('config, FOUNDRY_WORLD and imported worlds are stamped; a world made in the Foundry UI is not', async () => {
  const result = await bootWith(MIGRATIONS);
  assert.equal(result.success, true, result.error);
  assert.equal(result.steps.stamp.status, 'ok');
  assert.equal(await coreOf('cfg'), TARGET);
  assert.equal(await coreOf('envw'), TARGET);
  assert.equal(await coreOf('imported'), TARGET);
  assert.equal(await coreOf('ui'), OLD);
});

test('a core migration between the world version and the build fails the step and stamps nothing', async () => {
  const result = await bootWith(MIGRATIONS.replace('12:[', '"13.340":[migrateX],12:['));
  assert.equal(result.success, false);
  assert.match(result.error, /\bstamp\b/);
  assert.equal(result.steps.stamp.status, 'failed');
  assert.deepEqual(result.steps.stamp.blocked.map(b => b.id).sort(), ['cfg', 'envw', 'imported']);
  assert.match(result.steps.stamp.error, /'cfg' \(13\.340\)/);
  for (const id of ['cfg', 'envw', 'imported', 'ui']) assert.equal(await coreOf(id), OLD, id);
});

test('a core migration that the worlds have run, or no world to stamp, does not fail the boot', async () => {
  const inMajor = MIGRATIONS.replace('12:[', '"13.290":[migrateX],12:[');
  let result = await bootWith(inMajor);
  assert.equal(result.success, true, result.error);
  assert.equal(result.steps.stamp.status, 'ok');
  assert.equal(await coreOf('cfg'), TARGET);

  result = await bootWith(MIGRATIONS.replace('12:[', '"13.340":[migrateX],12:['), TARGET);
  assert.equal(result.success, true, result.error);
  assert.equal(result.steps.stamp.status, 'ok');
});

test('a missing migrations file skips the stamp with a warning and does not fail the boot', async () => {
  const result = await bootWith(null);
  assert.equal(result.success, true, result.error);
  assert.equal(result.steps.stamp.status, 'skipped');
  assert.match(result.steps.stamp.warning, /migrations\.mjs/);
  assert.equal(await coreOf('cfg'), OLD);
});

test('without a config, the default world on disk is stamped on later boots', async () => {
  await writeFile(join(APP_DIR, 'dist', 'migrations.mjs'), MIGRATIONS);
  await setWorlds(OLD);
  await mkdir(join(DATA, 'Data', 'worlds', 'world', 'data'), { recursive: true });
  await writeFile(worldPath('world'), JSON.stringify({ id: 'world', title: 'My World', system: 'mygame', coreVersion: OLD }));
  await rename(CONFIG, `${CONFIG}.off`);
  try {
    const result = await setup.main();
    assert.equal(result.configSource, 'import');
    assert.equal(result.steps.stamp.status, 'ok');
    assert.equal(await coreOf('world'), TARGET);
    assert.equal(await coreOf('imported'), TARGET);
    assert.equal(await coreOf('ui'), OLD);
    assert.equal(await coreOf('cfg'), OLD);
  } finally {
    await rename(`${CONFIG}.off`, CONFIG);
    await rm(join(DATA, 'Data', 'worlds', 'world'), { recursive: true, force: true });
  }
});
