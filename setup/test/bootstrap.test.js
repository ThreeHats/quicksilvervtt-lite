// Import (bootstrap) tests. Env is set before requiring the compiled modules so
// their path constants resolve into throwaway dirs. Covers placing a world from a
// directory and a zip source, skip-if-present, idempotency, and configFromImport.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, rm, stat } = require('node:fs/promises');
const { join } = require('node:path');
const zlib = require('node:zlib');
const os = require('node:os');
const { ClassicLevel } = require('classic-level');

let ROOT, DATA, IMPORT, boot, setup;

function crc32(buf) {
  let crc = ~0;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (~crc) >>> 0;
}

function makeZip(files) {
  const local = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name);
    const data = Buffer.from(f.data);
    const comp = zlib.deflateRawSync(data);
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    local.push(lh, name, comp);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(data.length, 24);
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
  const r = await boot.importSources();
  assert.deepEqual(r.worlds.map(w => w.id).sort(), ['w1', 'w2']);
  assert.ok(r.skipped.includes('existing'));

  assert.equal(JSON.parse(await readFile(join(DATA, 'Data', 'worlds', 'w1', 'world.json'), 'utf8')).id, 'w1');
  assert.equal(JSON.parse(await readFile(join(DATA, 'Data', 'worlds', 'w2', 'world.json'), 'utf8')).id, 'w2');
  assert.ok((await stat(join(DATA, 'Data', 'worlds', 'w2', 'data', '.keep'))).isFile()); // zip extracted fully
  assert.equal(await readFile(join(DATA, 'Data', 'worlds', 'existing', 'world.json'), 'utf8'), 'ORIGINAL');
});

test('a second run re-imports nothing', async () => {
  const r = await boot.importSources();
  assert.equal(r.worlds.length, 0);
});

test('configFromImport derives worlds, the dnd5e system, and a joinable GM', () => {
  const cfg = setup.configFromImport(
    [{ id: 'rotfm', title: 'RotFM', system: 'dnd5e', source: 'x.zip' }],
    { major: '13', full: '13.351' },
  );
  assert.deepEqual(cfg.worlds, [{ id: 'rotfm', title: 'RotFM', system: 'dnd5e' }]);
  assert.match(cfg.systems[0].manifest, /dnd5e/);
  assert.deepEqual(cfg.users, [{ name: 'Gamemaster' }]);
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
