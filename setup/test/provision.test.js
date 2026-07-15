// Provisioning-hardening tests: a module with an unusable manifest (path-
// traversal id) or a dead download is recorded as failed and skipped without
// aborting the run, and no traversal escapes Data/modules. Run with `npm test`.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, readdir, rm } = require('node:fs/promises');
const { join } = require('node:path');
const http = require('node:http');
const os = require('node:os');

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
