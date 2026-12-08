// `qsl config init` and `qsl config export`, and the effective config that each
// boot writes for the export. Env is set before requiring the compiled modules
// so their path constants land in a throwaway data dir.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, readdir, rename, rm, stat, chmod } = require('node:fs/promises');
const { join } = require('node:path');
const os = require('node:os');
const { ClassicLevel } = require('classic-level');

let ROOT, DATA, CONFIG, cli, schema, setup;

async function qsl(argv, stdin = '') {
  const out = { stdout: '', stderr: '' };
  const code = await cli.run(argv, {
    stdout: t => { out.stdout += t; },
    stderr: t => { out.stderr += t; },
    stdin: async () => stdin,
  });
  return { code, ...out };
}

async function userNames(world) {
  const db = new ClassicLevel(join(DATA, 'Data', 'worlds', world, 'data', 'users'), { valueEncoding: 'utf8' });
  const names = [];
  try {
    for await (const raw of db.values({ gt: '!users!', lt: '!users!\uffff' })) names.push(JSON.parse(raw).name);
  } finally { await db.close(); }
  return names.sort();
}

async function renameUser(world, from, to) {
  const db = new ClassicLevel(join(DATA, 'Data', 'worlds', world, 'data', 'users'), { valueEncoding: 'utf8' });
  try {
    for await (const [key, raw] of db.iterator({ gt: '!users!', lt: '!users!\uffff' })) {
      const doc = JSON.parse(raw);
      if (doc.name === from) await db.put(key, JSON.stringify({ ...doc, name: to }));
    }
  } finally { await db.close(); }
}

async function boot(requests = []) {
  const realFetch = global.fetch;
  global.fetch = async (url, init) => { requests.push({ url, init }); throw new Error('offline'); };
  try { return await setup.main(); } finally { global.fetch = realFetch; }
}

before(async () => {
  ROOT = await mkdtemp(join(os.tmpdir(), 'qsl-cli-'));
  DATA = join(ROOT, 'data');
  CONFIG = join(ROOT, 'foundry-config.json');
  const appDir = join(ROOT, 'app');
  await mkdir(appDir, { recursive: true });
  await writeFile(join(appDir, 'package.json'), JSON.stringify({ release: { generation: 13, build: 351 } }));

  const world = join(DATA, 'Data', 'worlds', 'imported');
  await mkdir(join(world, 'data'), { recursive: true });
  await writeFile(join(world, 'world.json'), JSON.stringify({ id: 'imported', title: 'Imported', system: 'mygame', coreVersion: '13.351' }));
  await writeFile(join(DATA, '.quicksilver-import-state.json'), JSON.stringify({
    sources: { 'a.zip:1:1': { at: '2026-01-01T00:00:00.000Z', worlds: ['imported'] } },
  }));

  delete process.env.FOUNDRY_LICENSE_KEY;
  delete process.env.FOUNDRY_WORLD;
  process.env.FOUNDRY_VERSION = '13.351';
  process.env.FOUNDRY_DATA = DATA;
  process.env.QUICKSILVER_CONFIG = CONFIG;
  process.env.QUICKSILVER_IMPORT = join(ROOT, 'no-import');
  process.env.FOUNDRY_APP_DIR = appDir;
  cli = require('../dist/cli.js');
  schema = require('../dist/schema.js');
  setup = require('../dist/setup.js');
});

after(async () => { await rm(ROOT, { recursive: true, force: true }); });

test('init writes a valid config with the dnd5e manifest of the image major', async () => {
  const r = await qsl(['config', 'init', '--world', 'my-world', '--module', 'https://example.com/a/module.json', '--module', 'https://example.com/b/module.json']);
  assert.equal(r.code, 0, r.stderr);
  const config = JSON.parse(r.stdout);
  assert.deepEqual(schema.validateConfig(config), []);
  assert.deepEqual(config, {
    world: { id: 'my-world', title: 'my-world', system: 'dnd5e' },
    system: { manifest: 'https://github.com/foundryvtt/dnd5e/releases/download/release-5.0.4/system.json' },
    modules: [{ manifest: 'https://example.com/a/module.json' }, { manifest: 'https://example.com/b/module.json' }],
  });
  assert.equal(r.stderr, 'World id: my-world\n');
});

test('init makes the id from a world name that is not a slug', async () => {
  const r = await qsl(['config', 'init', '--world', 'My World!']);
  assert.equal(r.code, 0, r.stderr);
  const config = JSON.parse(r.stdout);
  assert.equal(config.world.id, 'my-world');
  assert.equal(config.world.title, 'My World!');
  assert.equal(r.stderr, 'World id: my-world\n');
});

test('init reads the GM password from stdin or a file, never from an argument', async () => {
  const fromStdin = await qsl(['config', 'init', '--world', 'w', '--gm-password-file', '-'], 'hunter2\n');
  assert.equal(fromStdin.code, 0, fromStdin.stderr);
  assert.deepEqual(JSON.parse(fromStdin.stdout).users, [{ name: 'Gamemaster', role: 4, password: 'hunter2' }]);

  const file = join(ROOT, 'gm-password');
  await writeFile(file, 'from-file\n');
  const fromFile = await qsl(['config', 'init', '--world', 'w', '--gm-password-file', file]);
  assert.equal(JSON.parse(fromFile.stdout).users[0].password, 'from-file');

  const asArg = await qsl(['config', 'init', '--world', 'w', '--gm-password', 'x']);
  assert.equal(asArg.code, 2);
});

test('init refuses an empty GM password', async () => {
  const fromStdin = await qsl(['config', 'init', '--world', 'w', '--gm-password-file', '-'], '\n');
  assert.equal(fromStdin.code, 1);
  assert.equal(fromStdin.stdout, '');
  assert.match(fromStdin.stderr, /GM password from stdin is empty/);

  const file = join(ROOT, 'empty-password');
  await writeFile(file, '');
  const fromFile = await qsl(['config', 'init', '--world', 'w', '--gm-password-file', file]);
  assert.equal(fromFile.code, 1);
  assert.match(fromFile.stderr, /is empty/);
});

test('init needs a manifest for another system or an unknown Foundry version', async () => {
  const pf2e = await qsl(['config', 'init', '--world', 'w', '--system', 'pf2e']);
  assert.equal(pf2e.code, 1);
  assert.match(pf2e.stderr, /--system-manifest/);

  const withManifest = await qsl(['config', 'init', '--world', 'w', '--system', 'pf2e', '--system-manifest', 'https://example.com/system.json', '--system-version', '7.0.0']);
  assert.deepEqual(JSON.parse(withManifest.stdout).system, { manifest: 'https://example.com/system.json', version: '7.0.0' });

  await withoutInstall(async () => {
    delete process.env.FOUNDRY_VERSION;
    try {
      const unknown = await qsl(['config', 'init', '--world', 'w']);
      assert.equal(unknown.code, 1);
      assert.match(unknown.stderr, /Foundry version of this image is not known/);
    } finally { process.env.FOUNDRY_VERSION = '13.351'; }
  });
});

const DND5E_12 = 'https://github.com/foundryvtt/dnd5e/releases/download/release-4.3.8/system.json';
const DND5E_13 = 'https://github.com/foundryvtt/dnd5e/releases/download/release-5.0.4/system.json';

async function withoutInstall(fn) {
  const pkg = join(process.env.FOUNDRY_APP_DIR, 'package.json');
  await rename(pkg, `${pkg}.away`);
  try { await fn(); } finally { await rename(`${pkg}.away`, pkg); }
}

test('init takes the Foundry major from the installation, and from FOUNDRY_VERSION only without one', async () => {
  process.env.FOUNDRY_VERSION = '12.331';
  try {
    const installed = await qsl(['config', 'init', '--world', 'w']);
    assert.equal(installed.code, 0, installed.stderr);
    assert.equal(JSON.parse(installed.stdout).system.manifest, DND5E_13);

    await withoutInstall(async () => {
      const fallback = await qsl(['config', 'init', '--world', 'w']);
      assert.equal(fallback.code, 0, fallback.stderr);
      assert.equal(JSON.parse(fallback.stdout).system.manifest, DND5E_12);
    });
  } finally { process.env.FOUNDRY_VERSION = '13.351'; }
});

test('init --out does not replace a file without --force', async () => {
  const out = join(ROOT, 'out.json');
  await writeFile(out, 'keep');
  const refused = await qsl(['config', 'init', '--world', 'w', '--out', out]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /exists\. Use --force to replace it\./);
  assert.equal(await readFile(out, 'utf8'), 'keep');

  const forced = await qsl(['config', 'init', '--world', 'w', '--out', out, '--force']);
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(JSON.parse(await readFile(out, 'utf8')).world.id, 'w');
});

test('--out writes a 0600 file through a temp file that it always removes', async () => {
  const dir = join(ROOT, 'emit');
  await mkdir(dir);
  const out = join(dir, 'config.json');
  await writeFile(`${out}.tmp`, 'a file of the user');

  const created = await qsl(['config', 'init', '--world', 'w', '--out', out]);
  assert.equal(created.code, 0, created.stderr);
  assert.equal(JSON.parse(await readFile(out, 'utf8')).world.id, 'w');
  assert.equal((await stat(out)).mode & 0o777, 0o600);

  assert.equal((await qsl(['config', 'init', '--world', 'w', '--out', out])).code, 1);
  assert.equal((await qsl(['config', 'init', '--world', 'w', '--out', out, '--force'])).code, 0);
  assert.equal(await readFile(`${out}.tmp`, 'utf8'), 'a file of the user');
  assert.deepEqual((await readdir(dir)).sort(), ['config.json', 'config.json.tmp']);

  // A directory at the target makes the move fail after the temp file is written.
  const blocked = join(dir, 'blocked');
  await mkdir(blocked);
  assert.equal((await qsl(['config', 'init', '--world', 'w', '--out', blocked, '--force'])).code, 1);
  assert.deepEqual((await readdir(dir)).sort(), ['blocked', 'config.json', 'config.json.tmp']);

  assert.equal((await qsl(['config', 'init', '--world', 'w', '--out', join(dir, 'missing', 'x.json')])).code, 1);
  assert.deepEqual((await readdir(dir)).sort(), ['blocked', 'config.json', 'config.json.tmp']);
});

test('export before a boot names the reason', async () => {
  const r = await qsl(['config', 'export']);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'qsl: No boot has run. Start the container once, then run this command again.\n');
});

test('export gives the config of a boot with no config file', async () => {
  const result = await boot();
  assert.equal(result.configSource, 'import');
  assert.equal(result.success, true);
  assert.equal((await stat(join(DATA, '.quicksilver-effective-config.json'))).mode & 0o777, 0o600);

  const r = await qsl(['config', 'export']);
  assert.equal(r.code, 0, r.stderr);
  const config = JSON.parse(r.stdout);
  assert.deepEqual(schema.validateConfig(config), []);
  assert.deepEqual(config, {
    worlds: [{ id: 'imported', title: 'Imported', system: 'mygame' }],
    systems: [],
  });
  assert.deepEqual(await userNames('imported'), ['Gamemaster']);
});

test('a boot from the export does not make the provisioned Gamemaster again', async () => {
  await renameUser('imported', 'Gamemaster', 'Noah');
  const out = join(ROOT, 'from-export.json');
  assert.equal((await qsl(['config', 'export', '--out', out])).code, 0);
  await writeFile(CONFIG, await readFile(out, 'utf8'));
  try {
    const result = await boot();
    assert.equal(result.configSource, 'file');
    assert.equal(result.success, true);
    assert.deepEqual(await userNames('imported'), ['Noah']);
  } finally {
    await rm(CONFIG, { force: true });
    await renameUser('imported', 'Noah', 'Gamemaster');
  }
});

test('export redacts each secret unless --with-secrets is given, and keeps a tokenFile path', async () => {
  const tokenFile = join(ROOT, 'bundle-token');
  await writeFile(tokenFile, 'token-from-file\n');
  const fileConfig = {
    world: { id: 'imported' },
    users: [{ name: 'Gamemaster', role: 4, password: 'gm-secret' }],
    bundles: [{ id: 'paid', token: 'bundle-secret' }, { id: 'other', tokenFile }],
    backups: { enabled: false, webhookUrl: 'https://hooks.example.com/backups' },
    bloatTracking: { enabled: false, webhookUrl: 'https://hooks.example.com/bloat' },
  };
  await writeFile(CONFIG, JSON.stringify(fileConfig));
  try {
    const requests = [];
    const result = await boot(requests);
    assert.equal(result.configSource, 'file');
    assert.ok(JSON.stringify(requests).includes('token-from-file'), 'the boot sends the token from the file');

    const exported = await qsl(['config', 'export']);
    assert.match(exported.stderr, /does not redact settings values or manifest URLs/);
    const redacted = JSON.parse(exported.stdout);
    assert.equal(redacted.users[0].password, '<redacted>');
    assert.equal(redacted.bundles[0].token, '<redacted>');
    assert.equal(redacted.bundles[1].tokenFile, tokenFile);
    assert.equal(redacted.bundles[1].token, undefined);
    assert.equal(redacted.backups.webhookUrl, '<redacted>');
    assert.equal(redacted.bloatTracking.webhookUrl, '<redacted>');
    assert.deepEqual(schema.validateConfig(redacted), []);

    const out = join(ROOT, 'export.json');
    await writeFile(out, 'old');
    await chmod(out, 0o644);
    const full = await qsl(['config', 'export', '--with-secrets', '--out', out]);
    assert.equal(full.code, 0, full.stderr);
    assert.equal(full.stdout, '');
    assert.equal(full.stderr, '');
    const text = await readFile(out, 'utf8');
    assert.deepEqual(JSON.parse(text), fileConfig);
    assert.ok(!text.includes('token-from-file'));
    assert.equal((await stat(out)).mode & 0o777, 0o600);
    assert.ok(!(await readFile(join(DATA, '.quicksilver-effective-config.json'), 'utf8')).includes('token-from-file'));
  } finally { await rm(CONFIG, { force: true }); }
});

test('a config with a redacted secret stops the boot', async () => {
  await writeFile(CONFIG, JSON.stringify({
    world: { id: 'imported' },
    worlds: [{ id: 'imported', users: [{ name: 'Gamemaster', password: '<redacted>' }] }],
    bundles: [{ id: 'paid', token: '<redacted>' }],
  }));
  try {
    await assert.rejects(boot, {
      name: 'ConfigError',
      message: "worlds[0].users[0].password is '<redacted>'. Put the real value back, or remove the key.\n"
        + "bundles[0].token is '<redacted>'. Put the real value back, or remove the key.",
    });
    const result = JSON.parse(await readFile(join(DATA, '.quicksilver-setup-result.json'), 'utf8'));
    assert.equal(result.success, false);
    assert.match(result.error, /worlds\[0\]\.users\[0\]\.password is '<redacted>'/);
  } finally { await rm(CONFIG, { force: true }); }
});

test('no command, a bad command and --help print the usage', async () => {
  assert.equal((await qsl([])).code, 2);
  assert.equal((await qsl(['config', 'nope'])).code, 2);
  const help = await qsl(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /qsl config export/);
});
