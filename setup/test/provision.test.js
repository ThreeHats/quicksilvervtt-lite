// Provisioning tests, two groups. Hardening: a module with an unusable manifest
// (path-traversal id) or a dead download is recorded as failed and skipped
// without aborting the run, and no traversal escapes Data/modules. Convergence:
// re-provisioning the same DATA_DIR upserts settings/users toward the config —
// a true no-op when nothing changed, an update only on the changed entry, and
// in-app changes to values the config doesn't pin survive re-runs. `npm test`.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, readdir, rm } = require('node:fs/promises');
const { join } = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { ClassicLevel } = require('classic-level');

let ROOT, DATA, CONFIG, APP_DIR, setup, server, base;

before(async () => {
  ROOT = await mkdtemp(join(os.tmpdir(), 'qsl-provision-'));
  DATA = join(ROOT, 'data');
  CONFIG = join(ROOT, 'foundry-config.json');
  APP_DIR = join(ROOT, 'app');
  await mkdir(APP_DIR, { recursive: true });
  await writeFile(join(APP_DIR, 'package.json'), JSON.stringify({ release: { generation: 13, build: 351 } }));

  server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/badid/module.json') {
      // Hostile id: a path separator / traversal must be rejected before install.
      res.end(JSON.stringify({ id: '../evil', version: '1.0.0', download: `${base}/badid/evil.zip` }));
      return;
    }
    if (req.url === '/deaddl/module.json') {
      res.end(JSON.stringify({ id: 'deaddl', version: '1.0.0', download: `${base}/deaddl/missing.zip` }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;

  await writeFile(CONFIG, JSON.stringify({
    world: { id: 'test-world', title: 'Test World', system: 'dnd5e' },
    modules: [
      { manifest: `${base}/badid/module.json` },
      { manifest: `${base}/deaddl/module.json` },
    ],
  }));

  delete process.env.FOUNDRY_LICENSE_KEY;
  process.env.FOUNDRY_DATA = DATA;
  process.env.QUICKSILVER_CONFIG = CONFIG;
  process.env.FOUNDRY_APP_DIR = APP_DIR;
  setup = require('../dist/setup.js');
});

after(async () => {
  await new Promise(r => server.close(r));
  await rm(ROOT, { recursive: true, force: true });
});

test('main(): bad module manifests fail non-fatally; the world is still created', async () => {
  await setup.main();
  const result = JSON.parse(await readFile(join(DATA, '.quicksilver-setup-result.json'), 'utf8'));

  const [badId, deadDl] = result.steps.modules;
  assert.equal(badId.status, 'failed');
  assert.match(badId.error, /invalid package id/);
  assert.equal(deadDl.status, 'failed');
  assert.match(deadDl.error, /download failed|HTTP 404/);

  // Setup did not abort: the world was created despite both module failures.
  assert.ok(JSON.parse(await readFile(join(DATA, 'Data', 'worlds', 'test-world', 'world.json'), 'utf8')));
  assert.equal(result.success, false);
  assert.match(result.error, /module/);

  // The traversal id never created anything under (or above) Data/modules.
  const modules = await readdir(join(DATA, 'Data', 'modules')).catch(() => []);
  assert.deepEqual(modules, []);
  assert.equal((await readdir(DATA)).includes('evil'), false);
});

// --- Convergence / idempotency ----------------------------------------------
// These run in sequence, each re-invoking the (now re-entrant) main() against
// what the previous left behind, on a world of their own so the failing-module
// world above doesn't interfere. `cfg` is mutated between runs and re-applied.
const CONVERGE_WORLD = 'converge-world';
let cfg;

// Write cfg to the shared config path and run one provisioning pass, returning
// main()'s own result — no module-level state carries between in-process runs.
async function provision() {
  await writeFile(CONFIG, JSON.stringify(cfg));
  return setup.main();
}

// The converge-world's step group (its settings/users sub-steps) from a result.
function steps(result) {
  return result.steps.worlds.find(w => w.id === CONVERGE_WORLD);
}

// The users LevelDB is the same store setup writes; open it directly to read a
// user doc or to simulate an in-app edit. setup closes its handle before main()
// resolves, so there's no lock contention between runs.
async function withUsersDb(fn) {
  const db = new ClassicLevel(join(DATA, 'Data', 'worlds', CONVERGE_WORLD, 'data', 'users'), { valueEncoding: 'utf8' });
  try { return await fn(db); } finally { await db.close(); }
}

async function readUser(name) {
  return withUsersDb(async db => {
    for await (const [dbKey, raw] of db.iterator({ gt: '!users!', lt: '!users!\uffff' })) {
      const doc = JSON.parse(raw);
      if (doc.name === name) return { dbKey, doc };
    }
    return null;
  });
}

async function fingerprintOf(name) {
  const state = JSON.parse(await readFile(join(DATA, '.quicksilver-provision-state.json'), 'utf8'));
  return state.worlds[CONVERGE_WORLD].userPasswords[name];
}

test('convergence: first provision seeds settings+users; an unchanged re-run is a no-op', async () => {
  cfg = {
    world: { id: CONVERGE_WORLD, title: 'Converge', system: 'dnd5e' },
    settings: { 'core.nue.shownTips': true, 'core.time': 100 },
    users: [{ name: 'gm', password: 'p1', role: 4 }],
  };

  const first = steps(await provision());
  assert.equal(first.settings.created, 2);
  assert.equal(first.settings.updated, 0);
  assert.equal(first.settings.unchanged, 0);
  assert.equal(first.users.created, 1);
  assert.equal(first.users.updated, 0);
  assert.equal(first.users.unchanged, 0);

  const second = steps(await provision());
  assert.equal(second.settings.created, 0);
  assert.equal(second.settings.updated, 0);
  assert.equal(second.settings.unchanged, 2);
  assert.equal(second.users.created, 0);
  assert.equal(second.users.updated, 0);
  assert.equal(second.users.unchanged, 1);
});

test('convergence: changing one setting value updates only that key', async () => {
  cfg.settings['core.time'] = 200;
  const s = steps(await provision()).settings;
  assert.equal(s.created, 0);
  assert.equal(s.updated, 1);   // core.time
  assert.equal(s.unchanged, 1); // core.nue.shownTips left alone
});

test('convergence: adding a user creates only the new user', async () => {
  cfg.users.push({ name: 'player', password: 'pp', role: 1 });
  const u = steps(await provision()).users;
  assert.equal(u.created, 1);   // player
  assert.equal(u.updated, 0);
  assert.equal(u.unchanged, 1); // gm untouched
});

test('convergence: changing a role updates the user without moving the password fingerprint', async () => {
  const before = await fingerprintOf('gm');
  cfg.users[0].role = 3; // gm: GM → assistant
  const u = steps(await provision()).users;
  assert.equal(u.created, 0);
  assert.equal(u.updated, 1);   // gm role changed
  assert.equal(u.unchanged, 1); // player
  assert.equal((await readUser('gm')).doc.role, 3);
  assert.equal(await fingerprintOf('gm'), before); // config password unchanged → fingerprint held
});

test('convergence: an in-app password change survives an unchanged-config re-run', async () => {
  const gm = await readUser('gm');
  const inApp = { hash: 'in-app-changed-hash', salt: 'in-app-salt' };
  await withUsersDb(db => db.put(gm.dbKey, JSON.stringify({ ...gm.doc, password: inApp.hash, passwordSalt: inApp.salt })));
  const fpBefore = await fingerprintOf('gm');

  const u = steps(await provision()).users;
  assert.equal(u.updated, 0);   // nothing in the config changed
  assert.equal(u.unchanged, 2);
  const doc = (await readUser('gm')).doc;
  assert.equal(doc.password, inApp.hash);       // in-app change not clobbered
  assert.equal(doc.passwordSalt, inApp.salt);
  assert.equal(await fingerprintOf('gm'), fpBefore); // fingerprint held
});

test('convergence: changing the config password re-applies it and moves the fingerprint', async () => {
  const fpBefore = await fingerprintOf('gm');
  cfg.users[0].password = 'p2';
  const u = steps(await provision()).users;
  assert.equal(u.updated, 1);   // gm password re-applied
  assert.equal(u.unchanged, 1); // player
  const doc = (await readUser('gm')).doc;
  assert.notEqual(doc.password, 'in-app-changed-hash'); // config password overwrote the in-app one
  assert.notEqual(await fingerprintOf('gm'), fpBefore); // fingerprint moved with the changed password
});

test('convergence: a user with no role in the config keeps a role set in Foundry', async () => {
  cfg.users.push({ name: 'npc', password: 'n1' });
  assert.equal(steps(await provision()).users.created, 1);
  assert.equal((await readUser('npc')).doc.role, 4);

  const npc = await readUser('npc');
  await withUsersDb(db => db.put(npc.dbKey, JSON.stringify({ ...npc.doc, role: 1 })));
  const u = steps(await provision()).users;
  assert.equal(u.updated, 0);
  assert.equal((await readUser('npc')).doc.role, 1);
});

test('convergence: a password reset also resets a role that the config does not set', async () => {
  cfg.users[2].password = 'n2';
  const u = steps(await provision()).users;
  assert.equal(u.updated, 1);
  assert.equal((await readUser('npc')).doc.role, 4);
});

test('license: a stored key in another format is not signed again', async () => {
  await mkdir(join(DATA, 'Config'), { recursive: true });
  const stored = { host: os.hostname(), license: 'abcd-efgh-ijkl-mnop-qrst-uvwx', version: '11.293', signature: 'sig' };
  await writeFile(join(DATA, 'Config', 'license.json'), JSON.stringify(stored));
  process.env.FOUNDRY_LICENSE_KEY = ' ABCDEFGH IJKLMNOP-QRSTUVWX ';
  const realFetch = global.fetch;
  global.fetch = async () => { throw new Error('signed again'); };
  try {
    const result = await setup.main();
    assert.equal(result.steps.eula.status, 'ok', result.steps.eula.error);
    assert.equal(result.steps.eula.detail, 'already signed');
  } finally {
    global.fetch = realFetch;
    delete process.env.FOUNDRY_LICENSE_KEY;
  }
  assert.deepEqual(JSON.parse(await readFile(join(DATA, 'Config', 'license.json'), 'utf8')), stored);
});
