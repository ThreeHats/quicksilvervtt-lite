// foundry-config.json: schema validation (a malformed config must fail the boot,
// not fall back to a default world) and the optional module/system version pin.
// Env is set before requiring the compiled modules so their path constants land
// in a throwaway data dir. A tiny http server serves the package manifests.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, rm } = require('node:fs/promises');
const { join } = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { makeZip } = require('./zip');

const REPO = join(__dirname, '..', '..');
let ROOT, DATA, CONFIG, common, schema, setup;
let server, base;

const moduleZip = (id, version) => makeZip([{ name: 'module.json', data: Buffer.from(JSON.stringify({ id, title: id, version })) }]);

before(async () => {
  ROOT = await mkdtemp(join(os.tmpdir(), 'qsl-config-'));
  DATA = join(ROOT, 'data');
  CONFIG = join(ROOT, 'foundry-config.json');

  server = http.createServer((req, res) => {
    const m = req.url.match(/^\/module\/([^/]+)\/module\.json$/);
    if (m) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id: m[1], title: m[1], version: '2.0.0', download: `${base}/module/${m[1]}/${m[1]}.zip` }));
      return;
    }
    const z = req.url.match(/^\/module\/([^/]+)\/\1\.zip$/);
    if (z) {
      const buf = moduleZip(z[1], '2.0.0');
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Length', buf.length);
      res.end(buf);
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;

  process.env.FOUNDRY_DATA = DATA;
  process.env.QUICKSILVER_CONFIG = CONFIG;
  common = require('../dist/common.js');
  schema = require('../dist/schema.js');
  setup = require('../dist/setup.js');
});

after(async () => {
  await new Promise(r => server.close(r));
  await rm(ROOT, { recursive: true, force: true });
});

test('the shipped example config passes the schema', async () => {
  const example = JSON.parse(await readFile(join(REPO, 'foundry-config.example.json'), 'utf8'));
  assert.deepEqual(schema.validateConfig(example), []);
});

test('the committed schema file is the generated one', async () => {
  const committed = await readFile(join(REPO, 'setup', 'foundry-config.schema.json'), 'utf8');
  assert.deepEqual(JSON.parse(committed), schema.CONFIG_SCHEMA, 'run `pnpm run schema` in setup/');
  assert.equal(committed, require('../dist/gen-schema.js').renderSchema(), 'run `pnpm run schema` in setup/');
  assert.equal(schema.CONFIG_SCHEMA['x-schema-version'], 1);
});

test('the schema names each defect and leaves unknown keys alone', () => {
  assert.deepEqual(schema.validateConfig({
    world: { title: 'no id here' },
    modules: [{ manifest: `${base}/m.json` }, { version: '1.0.0' }],
    users: [{ name: 'GM', role: 9 }],
    settings: 'not an object',
    somethingNew: { whatever: true },
  }), [
    "world is missing 'id'",
    "modules[1] is missing 'manifest'",
    'users[0].role must be one of 1, 2, 3, 4',
    'settings must be an object',
  ]);
});

test('the slug rule refuses spaces, `.` and `..` in a world id and system', () => {
  const rule = "must match ^(?!\\.{1,2}$)[A-Za-z0-9_.-]+$. Use only letters, digits, '_', '.' and '-'.";
  assert.deepEqual(schema.validateConfig({ world: { id: 'My World' } }), [`world.id ${rule}`]);
  assert.deepEqual(schema.validateConfig({ world: { id: '..' } }), [`world.id ${rule}`]);
  assert.deepEqual(schema.validateConfig({ worlds: [{ id: '.', system: '..' }] }), [`worlds[0].id ${rule}`, `worlds[0].system ${rule}`]);
  assert.deepEqual(schema.validateConfig({ world: { id: 'a.b', system: '..x' } }), []);
});

test('a declared property set to null counts as absent', () => {
  // serde writes Option::None as null unless the field skips it.
  const withNulls = {
    world: { id: 'w', title: 'W', system: 'dnd5e', description: null },
    system: { manifest: `${base}/system.json`, version: null },
    users: [{ name: 'Gamemaster', role: 4, password: null }],
  };
  const omitted = {
    world: { id: 'w', title: 'W', system: 'dnd5e' },
    system: { manifest: `${base}/system.json` },
    users: [{ name: 'Gamemaster', role: 4 }],
  };
  assert.deepEqual(schema.validateConfig(withNulls), []);
  assert.deepEqual(schema.withoutNulls(withNulls), omitted);

  assert.deepEqual(schema.validateConfig({ world: { id: null } }), ["world is missing 'id'"]);
  assert.deepEqual(schema.validateConfig({ modules: [null] }), ['modules[0] must be an object']);
  assert.deepEqual(schema.withoutNulls({ settings: { 'x.y': null }, world: { id: 'w', settings: { 'a.b': null } } }),
    { settings: { 'x.y': null }, world: { id: 'w', settings: { 'a.b': null } } });
  assert.deepEqual(schema.withoutNulls({ world: null, other: null }), { other: null });
});

test('readConfigFile: absent is fine, malformed is fatal', async () => {
  assert.equal(await common.readConfigFile(), null); // no file yet

  await writeFile(CONFIG, '{ "world": { "id": "w" }');
  await assert.rejects(() => common.readConfigFile(), { name: 'ConfigError', message: /is not valid JSON/ });

  await writeFile(CONFIG, JSON.stringify({ world: { id: 'w' }, users: [{ role: 4 }] }));
  await assert.rejects(() => common.readConfigFile(), { name: 'ConfigError', message: /users\[0\] is missing 'name'/ });

  await writeFile(CONFIG, JSON.stringify({ world: { id: 'w', title: 'W', system: 'dnd5e' } }));
  assert.deepEqual(await common.readConfigFile(), { world: { id: 'w', title: 'W', system: 'dnd5e' } });

  await writeFile(CONFIG, JSON.stringify({ world: { id: 'w', title: 'W', system: 'dnd5e', description: null }, settings: { 'x.y': null } }));
  assert.deepEqual(await common.readConfigFile(), { world: { id: 'w', title: 'W', system: 'dnd5e' }, settings: { 'x.y': null } });

  await rm(CONFIG);
  await mkdir(CONFIG); // Docker bind-mounts a directory when the host file is missing
  assert.equal(await common.readConfigFile(), null);
});

test('an unpinned install keeps its current behavior', async () => {
  const step = { status: 'pending' };
  assert.equal(await setup.installPackage({ manifest: `${base}/module/alpha/module.json` }, 'module', step), '2.0.0');
  assert.equal(step.detail, 'installed');

  const again = { status: 'pending' };
  assert.equal(await setup.installPackage({ manifest: `${base}/module/alpha/module.json` }, 'module', again), '2.0.0');
  assert.equal(again.detail, 'already present');
});

test('a pin that the manifest does not hold fails instead of installing', async () => {
  const step = { status: 'pending' };
  assert.equal(await setup.installPackage({ manifest: `${base}/module/beta/module.json`, version: '1.0.0' }, 'module', step), null);
  assert.equal(step.status, 'failed');
  assert.match(step.error, /pinned v1\.0\.0 but the manifest resolves to v2\.0\.0/);
  assert.equal(await common.pathExists(join(DATA, 'Data', 'modules', 'beta')), false);
});

test('a pin that the installed copy does not hold fails instead of skipping', async () => {
  const dir = join(DATA, 'Data', 'modules', 'gamma');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'module.json'), JSON.stringify({ id: 'gamma', version: '1.0.0' }));

  const step = { status: 'pending' };
  assert.equal(await setup.installPackage({ manifest: `${base}/module/gamma/module.json`, version: '2.0.0' }, 'module', step), null);
  assert.equal(step.status, 'failed');
  assert.match(step.error, /pinned v2\.0\.0 but v1\.0\.0 is already installed/);

  const matched = { status: 'pending' };
  assert.equal(await setup.installPackage({ manifest: `${base}/module/gamma/module.json`, version: '1.0.0' }, 'module', matched), '1.0.0');
  assert.equal(matched.detail, 'already present');
});
