// Regression: streaming extraction silently drops entries from data-descriptor
// zips (common from GitHub, e.g. lib-wrapper); downloadAndExtract must read the
// central directory so every file lands.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, stat, rm } = require('node:fs/promises');
const { join } = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { makeDataDescriptorZip } = require('./zip');

let ROOT, DATA, CONFIG, APP_DIR, setup, server, base;

const MODULE_FILES = [
  { name: 'module.json', data: Buffer.from(JSON.stringify({ id: 'ddmod', title: 'DD Module', version: '1.0.0' })) },
  { name: 'scripts/main.js', data: Buffer.from('console.log("dd");') },
  { name: 'lang/en.json', data: Buffer.from('{"DD.Hello":"hi"}') },
  { name: 'templates/card.html', data: Buffer.from('<section>card</section>') },
];

before(async () => {
  ROOT = await mkdtemp(join(os.tmpdir(), 'qsl-extract-'));
  DATA = join(ROOT, 'data');
  CONFIG = join(ROOT, 'foundry-config.json');
  APP_DIR = join(ROOT, 'app');
  await mkdir(APP_DIR, { recursive: true });
  await writeFile(join(APP_DIR, 'package.json'), JSON.stringify({ release: { generation: 13, build: 351 } }));

  server = http.createServer((req, res) => {
    if (req.url === '/ddmod/module.json') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id: 'ddmod', title: 'DD Module', version: '1.0.0', download: `${base}/ddmod/module.zip` }));
      return;
    }
    if (req.url === '/ddmod/module.zip') {
      const buf = makeDataDescriptorZip(MODULE_FILES);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Length', buf.length);
      res.end(buf);
      return;
    }
    res.statusCode = 404; res.end('not found');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;

  await writeFile(CONFIG, JSON.stringify({
    world: { id: 'test-world', title: 'Test World', system: 'dnd5e' },
    modules: [{ manifest: `${base}/ddmod/module.json` }],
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

test('installs a data-descriptor zip completely — no silently dropped entries', async () => {
  const result = await setup.main();
  const mod = result.steps.modules[0];
  assert.equal(mod.status, 'ok', mod.error ?? 'module install failed');
  assert.equal(mod.id, 'ddmod');

  const modDir = join(DATA, 'Data', 'modules', 'ddmod');
  for (const f of MODULE_FILES) {
    const p = join(modDir, f.name);
    const s = await stat(p).catch(() => null);
    assert.ok(s?.isFile(), `expected ${f.name} to be extracted, but it was dropped`);
    assert.deepEqual(await readFile(p), f.data, `${f.name} contents must round-trip`);
  }
});
