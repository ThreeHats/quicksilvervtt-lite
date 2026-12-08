// A world.json id that is not a slug. The import places the world under an id
// from its directory name, and a later boot without a config file uses that id too.
// `pnpm test`.
'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, readdir, rm } = require('node:fs/promises');
const { join } = require('node:path');
const os = require('node:os');
const { ClassicLevel } = require('classic-level');

let ROOT, DATA;

async function userNames(id) {
  const db = new ClassicLevel(join(DATA, 'Data', 'worlds', id, 'data', 'users'), { valueEncoding: 'utf8' });
  const names = [];
  try {
    for await (const [, raw] of db.iterator({ gt: '!users!', lt: '!users!￿' })) names.push(JSON.parse(raw).name);
  } finally { await db.close(); }
  return names;
}

// A fresh data dir and import dir for each case. The setup modules read the
// paths when they load, thus each case loads them again.
async function prepare(name, srcRel, worldJson) {
  ROOT = await mkdtemp(join(os.tmpdir(), `qsl-import-id-${name}-`));
  DATA = join(ROOT, 'data');
  const appDir = join(ROOT, 'app');
  await mkdir(appDir, { recursive: true });
  await writeFile(join(appDir, 'package.json'), JSON.stringify({ release: { generation: 13, build: 351 } }));

  const src = join(ROOT, 'import', srcRel);
  await mkdir(join(src, 'data'), { recursive: true });
  await writeFile(join(src, 'world.json'), JSON.stringify(worldJson));

  delete process.env.FOUNDRY_LICENSE_KEY;
  delete process.env.FOUNDRY_WORLD;
  process.env.FOUNDRY_DATA = DATA;
  process.env.QUICKSILVER_CONFIG = join(ROOT, 'no-config.json');
  process.env.QUICKSILVER_IMPORT = join(ROOT, 'import');
  process.env.QUICKSILVER_KEEP_REMOTE_ASSETS = '1';
  process.env.FOUNDRY_APP_DIR = appDir;
  const dist = join(__dirname, '..', 'dist');
  for (const key of Object.keys(require.cache)) if (key.startsWith(dist)) delete require.cache[key];
  return require('../dist/setup.js');
}

afterEach(async () => { await rm(ROOT, { recursive: true, force: true }); });

async function expectProvisioned(setup, id) {
  for (let run = 0; run < 2; run++) {
    const result = await setup.main();
    assert.equal(result.success, true);
    assert.equal(result.configSource, 'import');
    assert.deepEqual(result.worldIds, [id]);
  }
  assert.deepEqual(await readdir(join(DATA, 'Data')), ['worlds'], 'nothing outside Data/worlds/');
  assert.deepEqual(await readdir(join(DATA, 'Data', 'worlds')), [id]);
  const wj = JSON.parse(await readFile(join(DATA, 'Data', 'worlds', id, 'world.json'), 'utf8'));
  assert.equal(wj.id, id);
  assert.deepEqual(await userNames(id), ['Gamemaster']);
}

test('an imported world.json id of `..` is provisioned under its directory name', async () => {
  const setup = await prepare('dotdot', join('dotdotsrc', 'dotdotworld'), { id: '..', title: 'Dot Dot', system: 'mygame', coreVersion: '13.351' });
  await expectProvisioned(setup, 'dotdotworld');
});

test('a directory name that is not a slug gives an id with each refused character as `-`', async () => {
  const setup = await prepare('space', 'My Export', { id: 'My World', title: 'My World', system: 'mygame', coreVersion: '13.351' });
  await expectProvisioned(setup, 'My-Export');
});

test('a failed source fails the import step and the boot goes on', async () => {
  const setup = await prepare('failed', 'goodworld', { id: 'goodworld', title: 'Good', system: 'mygame', coreVersion: '13.351' });
  await mkdir(join(ROOT, 'import', 'badsrc'), { recursive: true });
  await writeFile(join(ROOT, 'import', 'badsrc', 'world.json'), '{ not json');
  const result = await setup.main();
  assert.equal(result.success, false);
  assert.match(result.error, /\bimport\b/);
  assert.equal(result.steps.import.status, 'failed');
  assert.deepEqual(result.steps.import.failedSources.map(f => f.source), ['badsrc']);
  assert.deepEqual(result.worldIds, ['goodworld']);
  assert.deepEqual(await userNames('goodworld'), ['Gamemaster']);
});
