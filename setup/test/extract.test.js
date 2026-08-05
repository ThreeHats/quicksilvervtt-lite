// Regression: streaming extraction silently drops entries from data-descriptor
// zips (common from GitHub, e.g. lib-wrapper); downloadAndExtract must read the
// central directory so every file lands.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, stat, rm } = require('node:fs/promises');
const { join } = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const os = require('node:os');

let ROOT, DATA, CONFIG, APP_DIR, setup, server, base;

function crc32(buf) {
  let crc = ~0;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (~crc) >>> 0;
}

// Data-descriptor zip: local headers zero the size/CRC; real values trail each entry.
function makeDataDescriptorZip(files) {
  const local = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name);
    const comp = zlib.deflateRawSync(f.data);
    const crc = crc32(f.data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0008, 6); lh.writeUInt16LE(8, 8);       // flags bit 3; deflate
    lh.writeUInt16LE(name.length, 26);                         // crc/sizes left zero
    const dd = Buffer.alloc(16);
    dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc, 4);
    dd.writeUInt32LE(comp.length, 8); dd.writeUInt32LE(f.data.length, 12);
    local.push(lh, name, comp, dd);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0008, 8); cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(f.data.length, 24);
    cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += lh.length + name.length + comp.length + dd.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBuf, eocd]);
}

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
