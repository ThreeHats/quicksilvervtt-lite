// Bundle-support tests. Run with `npm test` (node --test). Env is set before
// requiring the compiled module so its path constants (FOUNDRY_DATA,
// QUICKSILVER_CONFIG, FOUNDRY_APP_DIR) resolve into a throwaway data dir. A tiny
// local http server stands in for the foundry-module-bundler-server, serving a
// fake bundle manifest, member manifests, and member zips.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, readdir, rm } = require('node:fs/promises');
const { join } = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const os = require('node:os');

let ROOT, DATA, CONFIG, APP_DIR, TOKENFILE, setup;
let server, base;
const authSeen = {};

function crc32(buf) {
  let crc = ~0;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (~crc) >>> 0;
}

// Minimal single-entry deflate zip — enough for unzipper.Extract to consume.
function makeZip(files) {
  const local = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name);
    const crc = crc32(f.data);
    const usize = f.data.length;
    const comp = zlib.deflateRawSync(f.data);
    const csize = comp.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(csize, 18); lh.writeUInt32LE(usize, 22);
    lh.writeUInt16LE(name.length, 26);
    local.push(lh, name, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(csize, 20); cd.writeUInt32LE(usize, 24);
    cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += lh.length + name.length + comp.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBuf, eocd]);
}

function moduleZip(id) {
  return makeZip([{ name: 'module.json', data: Buffer.from(JSON.stringify({ id, title: id, version: '1.0.0' })) }]);
}

before(async () => {
  ROOT = await mkdtemp(join(os.tmpdir(), 'qsl-bundle-'));
  DATA = join(ROOT, 'data');
  CONFIG = join(ROOT, 'foundry-config.json');
  APP_DIR = join(ROOT, 'app');
  TOKENFILE = join(ROOT, 'bundle_token');

  await mkdir(APP_DIR, { recursive: true });
  await writeFile(join(APP_DIR, 'package.json'), JSON.stringify({ release: { generation: 13, build: 351 } }));
  // Trailing newline proves the token is trimmed (docker-secret convention).
  await writeFile(TOKENFILE, 'secret-token-xyz\n');

  server = http.createServer((req, res) => {
    authSeen[req.url] = req.headers.authorization ?? null;

    if (req.url === '/bundle/abc/manifest') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        id: 'my-bundle',
        relationships: {
          requires: [
            { id: 'alpha', type: 'module', manifest: `${base}/module/alpha/module.json`, compatibility: { verified: '1.0.0' } },
            { id: 'shared', type: 'module', manifest: `${base}/module/shared/module.json`, compatibility: { verified: '1.0.0' } },
            { id: 'broken', type: 'module', manifest: `${base}/module/broken/module.json`, notes: 'Premium', compatibility: { verified: '1.0.0' } },
            { id: 'somesystem', type: 'system', manifest: `${base}/module/somesystem/module.json` },
          ],
        },
      }));
      return;
    }
    const mj = req.url.match(/^\/module\/([^/]+)\/module\.json$/);
    if (mj) {
      const id = mj[1];
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id, title: id, version: '1.0.0', download: `${base}/module/${id}/${id}.zip` }));
      return;
    }
    const z = req.url.match(/^\/module\/([^/]+)\/\1\.zip$/);
    if (z) {
      const id = z[1];
      if (id === 'broken') { res.statusCode = 404; res.end('gone'); return; } // premium member the operator can't fetch
      const buf = moduleZip(id);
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

  await writeFile(CONFIG, JSON.stringify({
    world: { id: 'test-world', title: 'Test World', system: 'dnd5e' },
    // 'shared' is installed explicitly first, so the bundle's 'shared' member dedupes.
    modules: [{ manifest: `${base}/module/shared/module.json` }],
    bundles: [{ id: 'abc', server: base, tokenFile: TOKENFILE }],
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

test('resolveBundleManifestUrl: id+server, id default base, direct manifest, invalid', () => {
  assert.deepEqual(setup.resolveBundleManifestUrl({ id: 'abc', server: 'https://x.dev/' }),
    { manifest: 'https://x.dev/bundle/abc/manifest', server: 'https://x.dev' });
  const def = setup.resolveBundleManifestUrl({ id: 'abc' });
  assert.equal(def.manifest, 'https://foundry-module-bundler.fly.dev/bundle/abc/manifest');
  assert.deepEqual(setup.resolveBundleManifestUrl({ manifest: 'https://h/bundle/x/manifest' }),
    { manifest: 'https://h/bundle/x/manifest', server: null });
  assert.throws(() => setup.resolveBundleManifestUrl({}));
});

test('resolveBundleToken: inline (trimmed), file (trimmed), none', async () => {
  assert.equal(await setup.resolveBundleToken({ token: '  tok\n' }), 'tok');
  assert.equal(await setup.resolveBundleToken({ tokenFile: TOKENFILE }), 'secret-token-xyz');
  assert.equal(await setup.resolveBundleToken({}), '');
});

test('bundleAuthHeaders: only same-origin gets the bearer token', () => {
  const auth = { token: 't', origin: 'https://bundler.dev' };
  assert.deepEqual(setup.bundleAuthHeaders(auth, 'https://bundler.dev/module/a.json'), { Authorization: 'Bearer t' });
  assert.equal(setup.bundleAuthHeaders(auth, 'https://github.com/x/module.json'), undefined); // no leak off-origin
  assert.equal(setup.bundleAuthHeaders(undefined, 'https://bundler.dev/x'), undefined);
});

test('main(): installs bundle members, dedupes, sends token, records per-member status', async () => {
  await setup.main();
  const result = JSON.parse(await readFile(join(DATA, '.quicksilver-setup-result.json'), 'utf8'));

  assert.equal(result.version, 2);
  assert.equal(result.steps.bundles.length, 1);
  const bundle = result.steps.bundles[0];
  assert.equal(bundle.status, 'ok');
  assert.equal(bundle.id, 'abc');
  assert.equal(bundle.server, base);
  assert.equal(bundle.manifest, `${base}/bundle/abc/manifest`);

  // Non-module member (type: system) is filtered out; the other three are recorded.
  assert.equal(bundle.modules.length, 3);
  const byId = Object.fromEntries(bundle.modules.map(m => [m.id, m]));
  assert.equal(byId.alpha.status, 'ok');
  assert.equal(byId.alpha.detail, 'installed');
  assert.equal(byId.shared.status, 'ok');
  assert.equal(byId.shared.detail, 'already present'); // dedupe: explicit module won
  assert.equal(byId.broken.status, 'failed');
  assert.ok(byId.broken.error);

  // Members landed on disk (or not, for the broken/system ones).
  const mods = await readdir(join(DATA, 'Data', 'modules'));
  assert.ok(mods.includes('alpha'));
  assert.ok(mods.includes('shared'));
  assert.ok(!mods.includes('broken'));
  assert.ok(!mods.includes('somesystem'));

  // Token sent as a Bearer header to the bundle manifest and same-origin members.
  assert.equal(authSeen['/bundle/abc/manifest'], 'Bearer secret-token-xyz');
  assert.equal(authSeen['/module/alpha/module.json'], 'Bearer secret-token-xyz');
  assert.equal(authSeen['/module/alpha/alpha.zip'], 'Bearer secret-token-xyz');

  // A failing member surfaces in overall success without aborting the run.
  assert.equal(result.success, false);
  assert.match(result.error, /bundle-module:broken/);
});
