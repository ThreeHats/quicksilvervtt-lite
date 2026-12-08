// Users without a config file. Only a world in the import record gets the blank
// `Gamemaster`, and only until the provision state records it. Other worlds in
// the data dir keep their users. A FOUNDRY_WORLD that is not on disk is created.
// A provision state that does not parse changes no users.
// `pnpm test`.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, rm, stat } = require('node:fs/promises');
const { join } = require('node:path');
const os = require('node:os');
const { ClassicLevel } = require('classic-level');

let ROOT, DATA, setup;

const usersDb = id => new ClassicLevel(join(DATA, 'Data', 'worlds', id, 'data', 'users'), { valueEncoding: 'utf8' });

async function readUsers(id) {
  const db = usersDb(id);
  const out = new Map();
  try {
    for await (const [dbKey, raw] of db.iterator({ gt: '!users!', lt: '!users!￿' })) {
      const doc = JSON.parse(raw);
      out.set(doc.name, { dbKey, doc });
    }
  } finally { await db.close(); }
  return out;
}

async function putUser(id, dbKey, doc) {
  const db = usersDb(id);
  try { await db.put(dbKey, JSON.stringify(doc)); } finally { await db.close(); }
}

async function addWorld(id, users) {
  const dir = join(DATA, 'Data', 'worlds', id);
  await mkdir(join(dir, 'data'), { recursive: true });
  await writeFile(join(dir, 'world.json'), JSON.stringify({ id, title: id, system: 'mygame', coreVersion: '13.351' }));
  for (const [i, u] of users.entries()) {
    await putUser(id, `!users!${id}${i}`, { _id: `${id}${i}`, name: u.name, role: u.role, password: u.password, passwordSalt: 'salt' });
  }
}

before(async () => {
  ROOT = await mkdtemp(join(os.tmpdir(), 'qsl-users-'));
  DATA = join(ROOT, 'data');
  const appDir = join(ROOT, 'app');
  await mkdir(appDir, { recursive: true });
  await writeFile(join(appDir, 'package.json'), JSON.stringify({ release: { generation: 13, build: 351 } }));

  await addWorld('local', [{ name: 'Gamemaster', role: 4, password: 'local-hash' }]);
  await addWorld('noah', [{ name: 'Noah', role: 4, password: 'noah-hash' }]);
  await addWorld('imported', [{ name: 'Gamemaster', role: 4, password: 'imported-hash' }]);
  await addWorld('renamed', []);
  await writeFile(join(DATA, '.quicksilver-import-state.json'), JSON.stringify({
    sources: {
      'a.zip:1:1': { at: '2026-01-01T00:00:00.000Z', worlds: ['imported', 'renamed'] },
      'b.zip:1:1': { at: '2026-01-01T00:00:00.000Z' },
    },
  }));

  delete process.env.FOUNDRY_LICENSE_KEY;
  delete process.env.FOUNDRY_WORLD;
  process.env.FOUNDRY_DATA = DATA;
  process.env.QUICKSILVER_CONFIG = join(ROOT, 'no-config.json');
  process.env.QUICKSILVER_IMPORT = join(ROOT, 'no-import');
  process.env.FOUNDRY_APP_DIR = appDir;
  setup = require('../dist/setup.js');
});

after(async () => { await rm(ROOT, { recursive: true, force: true }); });

test('first boot: only imported worlds get a blank Gamemaster; other worlds keep their users', async () => {
  const result = await setup.main();
  assert.equal(result.configSource, 'import');
  assert.equal(result.success, true);

  const local = (await readUsers('local')).get('Gamemaster').doc;
  assert.equal(local.password, 'local-hash');
  assert.equal(local.role, 4);
  assert.deepEqual([...(await readUsers('noah')).keys()], ['Noah']);

  assert.notEqual((await readUsers('imported')).get('Gamemaster').doc.password, 'imported-hash');
  assert.equal((await readUsers('renamed')).get('Gamemaster').doc.role, 4);

  // No FOUNDRY_WORLD: no stray default world.
  await assert.rejects(stat(join(DATA, 'Data', 'worlds', 'world')));
});

test('later boots: a password set in Foundry survives, and a renamed Gamemaster is not created again', async () => {
  const imported = (await readUsers('imported')).get('Gamemaster');
  await putUser('imported', imported.dbKey, { ...imported.doc, password: 'set-later', role: 2 });
  const renamed = (await readUsers('renamed')).get('Gamemaster');
  await putUser('renamed', renamed.dbKey, { ...renamed.doc, name: 'GM2' });

  await setup.main();

  const gm = (await readUsers('imported')).get('Gamemaster').doc;
  assert.equal(gm.password, 'set-later');
  assert.equal(gm.role, 2);
  assert.deepEqual([...(await readUsers('renamed')).keys()], ['GM2']);
});

test('FOUNDRY_WORLD that is not on disk is created next to the existing worlds', async () => {
  await mkdir(join(DATA, 'Data', 'systems', 'dnd5e'), { recursive: true });
  await writeFile(join(DATA, 'Data', 'systems', 'dnd5e', 'system.json'), JSON.stringify({ id: 'dnd5e', version: '5.0.4' }));
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ id: 'dnd5e', version: '5.0.4' }) });
  process.env.FOUNDRY_WORLD = 'new-world';
  let result;
  try { result = await setup.main(); }
  finally { global.fetch = realFetch; delete process.env.FOUNDRY_WORLD; }

  assert.equal(result.success, true);
  assert.ok(result.worldIds.includes('new-world'));
  const wj = JSON.parse(await readFile(join(DATA, 'Data', 'worlds', 'new-world', 'world.json'), 'utf8'));
  assert.equal(wj.title, 'My World');
  assert.equal(wj.system, 'dnd5e');
  assert.equal(wj.systemVersion, '5.0.4');
});

test('a truncated provision state fails the users step and keeps a password set in Foundry', async () => {
  const statePath = join(DATA, '.quicksilver-provision-state.json');
  const full = await readFile(statePath, 'utf8');
  const truncated = full.slice(0, Math.floor(full.length / 2));
  await writeFile(statePath, truncated);

  const result = await setup.main();

  assert.equal(result.success, false);
  const users = result.steps.worlds.find(w => w.id === 'imported').users;
  assert.equal(users.status, 'failed');
  assert.match(users.error, /not a valid provision state/);
  const gm = (await readUsers('imported')).get('Gamemaster').doc;
  assert.equal(gm.password, 'set-later');
  assert.equal(gm.role, 2);
  assert.equal(await readFile(statePath, 'utf8'), truncated);
});
