import { ClassicLevel } from 'classic-level';
import unzipper from 'unzipper';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { mkdir, cp, readdir, stat, readFile, writeFile, rm } from 'fs/promises';
import { join } from 'path';
import { hostname as osHostname } from 'os';
import { randomBytes, pbkdf2Sync } from 'crypto';

interface WorldConfig {
  id: string;
  title: string;
  system: string;
  description?: string;
}

interface PackageConfig {
  manifest: string;
}

interface UserConfig {
  name: string;
  password?: string;
  role?: number; // 1=player, 2=trusted, 3=assistant GM, 4=GM (default)
}

interface Config {
  world: WorldConfig;
  system?: PackageConfig;
  modules?: PackageConfig[];
  settings?: Record<string, unknown>;
  users?: UserConfig[];
}

interface ManifestJson {
  id?: string;
  name?: string;
  version?: string;
  download?: string;
  [key: string]: unknown;
}

interface FoundryVersion {
  full: string;   // e.g. "13.351"
  major: string;  // e.g. "13"
}

// Default dnd5e system manifest per Foundry major version.
// Override by providing a config file with a system.manifest field.
const DEFAULT_SYSTEM_MANIFESTS: Record<string, string> = {
  '11': 'https://github.com/foundryvtt/dnd5e/releases/download/release-2.4.1/system.json',
  '12': 'https://github.com/foundryvtt/dnd5e/releases/download/release-4.3.8/system.json',
  '13': 'https://github.com/foundryvtt/dnd5e/releases/download/release-5.0.4/system.json',
  '14': 'https://github.com/foundryvtt/dnd5e/releases/download/release-5.0.4/system.json',
};

const DATA_DIR = process.env.FOUNDRY_DATA ?? '/data';
const CONFIG_PATH = process.env.QUICKSILVER_CONFIG ?? '/foundry-config.json';
const DEV_MODULES_DIR = '/dev-modules';
// Foundry install dir (felddy unzips the release here). Override if relocated.
const FOUNDRY_APP_DIR = process.env.FOUNDRY_APP_DIR ?? '/home/node/resources/app';

// Read the installed Foundry version from its package.json — the single source
// of truth. Our patch only runs after felddy finishes installing, so this file
// always exists at this point; a missing/malformed file is a hard error.
async function detectFoundryVersion(): Promise<FoundryVersion> {
  const pkgPath = join(FOUNDRY_APP_DIR, 'package.json');
  const { release } = JSON.parse(await readFile(pkgPath, 'utf8'));
  return { full: `${release.generation}.${release.build}`, major: String(release.generation) };
}

async function signLicense() {
  const raw = (process.env.FOUNDRY_LICENSE_KEY ?? '').replace(/-/g, '').trim().toUpperCase();
  if (!raw || !/^[A-Z0-9]{24}$/.test(raw)) {
    console.log('[quicksilver] FOUNDRY_LICENSE_KEY not set, skipping auto-sign (EULA click required on first run)');
    return;
  }

  const configDir = join(DATA_DIR, 'Config');
  const licensePath = join(configDir, 'license.json');

  try {
    const existing = JSON.parse(await readFile(licensePath, 'utf8'));
    if (existing.signature) {
      console.log('[quicksilver] License already signed');
      return;
    }
  } catch { /* file absent — proceed */ }

  const host = osHostname();
  const body = JSON.stringify({ host, license: raw, version: '11.293' });

  console.log(`[quicksilver] Signing license for host "${host}"...`);
  let data: { signature?: string; status?: string; message?: string };
  try {
    const res = await fetch('https://api.foundryvtt.com/_api/license/sign/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'APIKey:foundryvtt_hkmg5t4zxc092e31mkfbg3' },
      body,
    });
    data = await res.json() as typeof data;
  } catch (err) {
    console.warn('[quicksilver] License signing request failed:', err);
    return;
  }

  if (!data.signature) {
    console.warn('[quicksilver] License signing failed:', data.message ?? 'no signature returned');
    return;
  }

  await mkdir(configDir, { recursive: true });
  await writeFile(licensePath, JSON.stringify({
    host,
    license: raw,
    version: '11.293',
    time: new Date().toISOString(),
    signature: data.signature,
  }, null, 2));
  console.log('[quicksilver] License signed and saved — Foundry will start without the EULA page');
}

async function main() {
  const version = await detectFoundryVersion();
  console.log(`[quicksilver] Setting up Foundry data at ${DATA_DIR} (Foundry v${version.full})`);

  await signLicense();

  // FOUNDRY_WORLD env var (set by the compose file) is used as fallback world id
  // so the default world matches what felddy will try to auto-launch.
  const defaultWorldId = (process.env.FOUNDRY_WORLD ?? 'world').trim();

  let config: Config;
  try {
    // If the host file doesn't exist, Docker bind-mounts a directory instead.
    // Guard against that by checking it's actually a regular file.
    const s = await stat(CONFIG_PATH).catch(() => null);
    if (!s?.isFile()) throw new Error('not a file');
    config = JSON.parse(await readFile(CONFIG_PATH, 'utf8')) as Config;
  } catch {
    console.log(`[quicksilver] No config file at ${CONFIG_PATH}, using defaults`);
    config = {
      world: { id: defaultWorldId, title: 'My World', system: 'dnd5e' },
      system: { manifest: DEFAULT_SYSTEM_MANIFESTS[version.major] ?? DEFAULT_SYSTEM_MANIFESTS['13'] },
      settings: { 'core.nue.shownTips': true },
    };
  }

  let systemVersion = '0';
  if (config.system?.manifest) {
    systemVersion = await installPackage(config.system.manifest, 'system') ?? '0';
  }

  for (const mod of config.modules ?? []) {
    await installPackage(mod.manifest, 'module');
  }

  await installDevModules();

  // Users and settings are written only when the world is first created —
  // re-running on an existing world would duplicate entries and clobber changes.
  const created = await createWorld(config.world, systemVersion, version);
  if (created) {
    if (config.users && config.users.length > 0) {
      await writeUsers(config.world.id, config.users);
    }
    if (config.settings && Object.keys(config.settings).length > 0) {
      await writeSettings(config.world.id, config.settings);
    }
  }

  console.log('[quicksilver] Setup complete');
}

async function installPackage(manifestUrl: string, type: 'system' | 'module'): Promise<string | null> {
  console.log(`[quicksilver] Fetching ${type} manifest: ${manifestUrl}`);
  let manifest: ManifestJson;
  try {
    const res = await fetch(manifestUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    manifest = (await res.json()) as ManifestJson;
  } catch (err) {
    console.error(`[quicksilver] Failed to fetch manifest ${manifestUrl}: ${err}`);
    return null;
  }

  const id = manifest.id ?? manifest.name;
  if (!id) {
    console.error(`[quicksilver] Manifest missing id/name field: ${manifestUrl}`);
    return null;
  }

  const subDir = type === 'system' ? 'systems' : 'modules';
  const targetDir = join(DATA_DIR, 'Data', subDir, id);

  if (await pathExists(targetDir)) {
    console.log(`[quicksilver] ${type} '${id}' already present, skipping`);
    return manifest.version ?? null;
  }

  const downloadUrl = manifest.download;
  if (!downloadUrl) {
    console.error(`[quicksilver] Manifest for '${id}' has no download URL`);
    return null;
  }

  console.log(`[quicksilver] Downloading ${type} '${id}' from ${downloadUrl}`);
  await downloadAndExtract(downloadUrl, targetDir);
  console.log(`[quicksilver] Installed ${type}: ${id} v${manifest.version ?? '?'}`);
  return manifest.version ?? null;
}

async function installDevModules() {
  let entries: string[];
  try {
    entries = await readdir(DEV_MODULES_DIR);
  } catch {
    return; // /dev-modules not mounted
  }

  for (const entry of entries) {
    const src = join(DEV_MODULES_DIR, entry);
    const s = await stat(src).catch(() => null);
    if (!s?.isDirectory()) continue;

    const dst = join(DATA_DIR, 'Data', 'modules', entry);
    await mkdir(dst, { recursive: true });
    await cp(src, dst, { recursive: true, force: true });
    console.log(`[quicksilver] Installed dev module: ${entry}`);
  }
}

// Returns true if the world was newly created, false if it already existed.
async function createWorld(world: WorldConfig, systemVersion: string, version: FoundryVersion): Promise<boolean> {
  const worldDir = join(DATA_DIR, 'Data', 'worlds', world.id);
  const worldJsonPath = join(worldDir, 'world.json');

  if (await pathExists(worldJsonPath)) {
    console.log(`[quicksilver] World '${world.id}' already exists, skipping`);
    return false;
  }

  await mkdir(join(worldDir, 'data'), { recursive: true });
  await writeFile(worldJsonPath, JSON.stringify({
    id: world.id,
    title: world.title,
    system: world.system,
    description: world.description ?? '',
    // Exact installed version so Foundry doesn't flag the world as
    // UNVERIFIED_GENERATION and refuse to auto-launch it.
    coreVersion: version.full,
    compatibility: { minimum: version.major, verified: version.full },
    systemVersion,
    lastPlayed: null,
    playtime: 0,
  }, null, 2));
  console.log(`[quicksilver] Created world: ${world.id}`);
  return true;
}

async function writeSettings(worldId: string, settings: Record<string, unknown>) {
  const dbPath = join(DATA_DIR, 'Data', 'worlds', worldId, 'data', 'settings');
  await mkdir(dbPath, { recursive: true });

  const db = new ClassicLevel(dbPath, { valueEncoding: 'utf8' });
  const now = Date.now();
  const stats = {
    compendiumSource: null,
    duplicateSource: null,
    exportSource: null,
    coreVersion: null,
    systemId: null,
    systemVersion: null,
    createdTime: now,
    modifiedTime: now,
    lastModifiedBy: null,
  };

  const batch = db.batch();
  for (const [key, value] of Object.entries(settings)) {
    const id = generateFoundryId();
    const storedValue = JSON.stringify(value);
    const doc = { key, user: null, value: storedValue, _id: id, _stats: stats };
    batch.put(`!settings!${id}`, JSON.stringify(doc));
  }
  await batch.write();
  await db.close();

  console.log(`[quicksilver] Wrote ${Object.keys(settings).length} settings for world '${worldId}'`);
}

// Force a real runtime dynamic import: this script is compiled to CommonJS, where
// tsc would otherwise downlevel import() to require() (which can't load ESM).
const esmImport = new Function('p', 'return import(p)') as (p: string) => Promise<{
  createPassword(password: string): { hash: string; salt: string };
}>;

// Hash via the installed Foundry's own auth.createPassword so we match whatever
// KDF that build uses (auth.mjs only needs node:crypto, so it imports in isolation).
// Falls back to pbkdf2 below only if the module can't be loaded.
async function makePassword(password: string): Promise<{ hash: string; salt: string }> {
  try {
    const auth = await esmImport(join(FOUNDRY_APP_DIR, 'dist', 'core', 'auth.mjs'));
    return auth.createPassword(password);
  } catch (err) {
    console.warn(`[quicksilver] Could not use Foundry's own password hashing, falling back: ${err}`);
    const salt = generateFoundryId() + generateFoundryId() + generateFoundryId() + generateFoundryId();
    return { hash: pbkdf2Sync(password, salt, 1000, 64, 'sha512').toString('hex'), salt };
  }
}

async function writeUsers(worldId: string, users: UserConfig[]) {
  const dbPath = join(DATA_DIR, 'Data', 'worlds', worldId, 'data', 'users');
  await mkdir(dbPath, { recursive: true });

  const db = new ClassicLevel(dbPath, { valueEncoding: 'utf8' });
  const now = Date.now();
  const batch = db.batch();
  for (const user of users) {
    const id = generateFoundryId();
    const doc: Record<string, unknown> = {
      name: user.name,
      role: user.role ?? 4,
      _id: id,
      avatar: null,
      character: null,
      color: `#${randomBytes(3).toString('hex')}`,
      pronouns: '',
      hotbar: {},
      permissions: {},
      flags: {},
      _stats: {
        compendiumSource: null, duplicateSource: null, exportSource: null,
        coreVersion: null, systemId: null, systemVersion: null,
        createdTime: now, modifiedTime: now, lastModifiedBy: null,
      },
    };
    // Always store a hash (empty-string password when none configured) so the user
    // is loginable headlessly — Foundry has no passwordless join path.
    const { hash, salt } = await makePassword(user.password ?? '');
    doc.password = hash;
    doc.passwordSalt = salt;
    batch.put(`!users!${id}`, JSON.stringify(doc));
  }
  await batch.write();
  await db.close();

  console.log(`[quicksilver] Wrote ${users.length} user(s) for world '${worldId}'`);
}

// Foundry uses 16-char base62 IDs (matching foundry.utils.randomID())
function generateFoundryId(): string {
  const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  const bytes = randomBytes(16);
  return Array.from(bytes).map(b => chars[b % chars.length]).join('');
}

async function downloadAndExtract(url: string, targetDir: string) {
  const tmpDir = `${targetDir}.tmp`;
  await mkdir(tmpDir, { recursive: true });

  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to download ${url}: HTTP ${res.status}`);

    const nodeStream = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
    await pipeline(nodeStream, unzipper.Extract({ path: tmpDir }));

    // Zip may extract to a subdirectory (e.g. dnd5e/) — find where manifest lives
    const manifestDir = await findManifestDir(tmpDir);
    await mkdir(join(targetDir, '..'), { recursive: true });
    await cp(manifestDir, targetDir, { recursive: true });
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function findManifestDir(dir: string): Promise<string> {
  for (const name of ['module.json', 'system.json']) {
    if (await pathExists(join(dir, name))) return dir;
  }
  // Check one level of subdirectories
  const entries = await readdir(dir).catch(() => [] as string[]);
  for (const entry of entries) {
    const subdir = join(dir, entry);
    const s = await stat(subdir).catch(() => null);
    if (!s?.isDirectory()) continue;
    for (const name of ['module.json', 'system.json']) {
      if (await pathExists(join(subdir, name))) return subdir;
    }
  }
  throw new Error(`No module.json or system.json found in ${dir}`);
}

async function pathExists(p: string): Promise<boolean> {
  return stat(p).then(() => true).catch(() => false);
}

main().catch(err => {
  console.error('[quicksilver] Setup failed:', err);
  process.exit(1);
});
