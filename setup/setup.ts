import { ClassicLevel } from 'classic-level';
import unzipper from 'unzipper';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { mkdir, cp, readdir, stat, readFile, writeFile, rm } from 'fs/promises';
import { join } from 'path';
import { hostname as osHostname } from 'os';
import { randomBytes, pbkdf2Sync, createHash } from 'crypto';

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

// Per-step provisioning outcome, aggregated into the machine-readable result
// file so an orchestrator (e.g. gm-daemon) can verify provisioning without
// parsing logs. 'pending' only exists in memory: recordStep() resolves it to
// 'ok' or 'failed' before the file is written.
interface StepStatus {
  status: 'pending' | 'ok' | 'skipped' | 'failed';
  [key: string]: unknown;
}

interface SetupResult {
  version: number;
  startedAt: string;
  finishedAt: string | null;
  foundryVersion: string | null;
  configSource: 'file' | 'defaults' | null;
  worldId: string | null;
  success: boolean;
  error: string | null;
  steps: {
    eula: StepStatus | null;
    system: StepStatus | null;
    modules: StepStatus[];
    devModules: StepStatus | null;
    world: StepStatus | null;
    settings: StepStatus | null;
    users: StepStatus | null;
  };
}

const result: SetupResult = {
  version: 1,
  startedAt: new Date().toISOString(),
  finishedAt: null,
  foundryVersion: null,
  configSource: null,
  worldId: null,
  success: false,
  error: null,
  steps: { eula: null, system: null, modules: [], devModules: null, world: null, settings: null, users: null },
};

const RESULT_FILENAME = '.quicksilver-setup-result.json';

async function writeResultFile() {
  result.finishedAt = new Date().toISOString();
  const path = join(DATA_DIR, RESULT_FILENAME);
  try {
    await mkdir(DATA_DIR, { recursive: true });
    await writeFile(path, JSON.stringify(result, null, 2));
    console.log(`[quicksilver] Wrote setup result to ${path}`);
  } catch (err) {
    console.warn(`[quicksilver] Could not write setup result file: ${err}`);
  }
}

// Run one provisioning step, folding its outcome into `step`. A step function
// may refine its own status/fields (e.g. 'skipped'); recordStep only resolves
// a still-'pending' status to 'ok', and turns thrown errors into 'failed'
// before rethrowing so fatal errors still abort setup.
async function recordStep<T>(step: StepStatus, fn: () => Promise<T>): Promise<T> {
  try {
    const out = await fn();
    if (step.status === 'pending') step.status = 'ok';
    return out;
  } catch (err) {
    step.status = 'failed';
    step.error = err instanceof Error ? err.message : String(err);
    throw err;
  }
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

async function signLicense(step: StepStatus) {
  const raw = (process.env.FOUNDRY_LICENSE_KEY ?? '').replace(/-/g, '').trim().toUpperCase();
  if (!raw || !/^[A-Z0-9]{24}$/.test(raw)) {
    console.log('[quicksilver] FOUNDRY_LICENSE_KEY not set, skipping auto-sign (EULA click required on first run)');
    step.status = 'skipped';
    step.reason = 'no license key available';
    return;
  }

  const configDir = join(DATA_DIR, 'Config');
  const licensePath = join(configDir, 'license.json');

  try {
    const existing = JSON.parse(await readFile(licensePath, 'utf8'));
    if (existing.signature) {
      console.log('[quicksilver] License already signed');
      step.detail = 'already signed';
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
    step.status = 'failed';
    step.error = `signing request failed: ${err instanceof Error ? err.message : String(err)}`;
    return;
  }

  if (!data.signature) {
    console.warn('[quicksilver] License signing failed:', data.message ?? 'no signature returned');
    step.status = 'failed';
    step.error = data.message ?? 'no signature returned';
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
  result.foundryVersion = version.full;
  console.log(`[quicksilver] Setting up Foundry data at ${DATA_DIR} (Foundry v${version.full})`);

  result.steps.eula = { status: 'pending' };
  await recordStep(result.steps.eula, () => signLicense(result.steps.eula!));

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
    result.configSource = 'file';
  } catch {
    console.log(`[quicksilver] No config file at ${CONFIG_PATH}, using defaults`);
    result.configSource = 'defaults';
    config = {
      world: { id: defaultWorldId, title: 'My World', system: 'dnd5e' },
      system: { manifest: DEFAULT_SYSTEM_MANIFESTS[version.major] ?? DEFAULT_SYSTEM_MANIFESTS['13'] },
      settings: { 'core.nue.shownTips': true },
    };
  }
  result.worldId = config.world.id;

  let systemVersion = '0';
  if (config.system?.manifest) {
    const step: StepStatus = { status: 'pending', manifest: config.system.manifest };
    result.steps.system = step;
    systemVersion = await recordStep(step, () => installPackage(config.system!.manifest, 'system', step)) ?? '0';
  }

  for (const mod of config.modules ?? []) {
    const step: StepStatus = { status: 'pending', manifest: mod.manifest };
    result.steps.modules.push(step);
    await recordStep(step, () => installPackage(mod.manifest, 'module', step));
  }

  result.steps.devModules = { status: 'pending' };
  await recordStep(result.steps.devModules, () => installDevModules(result.steps.devModules!));

  const worldStep: StepStatus = { status: 'pending' };
  result.steps.world = worldStep;
  const created = await recordStep(worldStep, () => createWorld(config.world, systemVersion, version));
  worldStep.action = created ? 'created' : 'updated';

  // Users and settings are upserted on every run — on a fresh world this
  // seeds them, on an existing world it applies config changes (new entries
  // added, changed values updated, everything else left untouched), so
  // re-provisioning an already-created world converges on the config instead
  // of being skipped.
  if (config.users && config.users.length > 0) {
    const step: StepStatus = { status: 'pending' };
    result.steps.users = step;
    await recordStep(step, () => upsertUsers(config.world.id, config.users!, step));
  }
  if (config.settings && Object.keys(config.settings).length > 0) {
    const step: StepStatus = { status: 'pending' };
    result.steps.settings = step;
    await recordStep(step, () => upsertSettings(config.world.id, config.settings!, step));
  }

  // Overall success means every recorded step succeeded — non-fatal step
  // failures (e.g. an unreachable module manifest) don't abort setup, but an
  // orchestrator verifying provisioning must still be able to see them.
  const flatSteps = Object.entries(result.steps).flatMap(([name, s]) =>
    (Array.isArray(s) ? s : s ? [s] : []).map(step => ({ name, step })));
  const failed = flatSteps.filter(({ step }) => step.status === 'failed');
  result.success = failed.length === 0;
  if (!result.success) {
    result.error = `step(s) failed: ${failed.map(f => f.name).join(', ')}`;
  }
  await writeResultFile();

  console.log('[quicksilver] Setup complete');
}

async function installPackage(manifestUrl: string, type: 'system' | 'module', step: StepStatus): Promise<string | null> {
  console.log(`[quicksilver] Fetching ${type} manifest: ${manifestUrl}`);
  let manifest: ManifestJson;
  try {
    const res = await fetch(manifestUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    manifest = (await res.json()) as ManifestJson;
  } catch (err) {
    console.error(`[quicksilver] Failed to fetch manifest ${manifestUrl}: ${err}`);
    step.status = 'failed';
    step.error = `failed to fetch manifest: ${err instanceof Error ? err.message : String(err)}`;
    return null;
  }

  const id = manifest.id ?? manifest.name;
  if (!id) {
    console.error(`[quicksilver] Manifest missing id/name field: ${manifestUrl}`);
    step.status = 'failed';
    step.error = 'manifest missing id/name field';
    return null;
  }
  step.id = id;
  step.version = manifest.version ?? null;

  const subDir = type === 'system' ? 'systems' : 'modules';
  const targetDir = join(DATA_DIR, 'Data', subDir, id);

  if (await pathExists(targetDir)) {
    console.log(`[quicksilver] ${type} '${id}' already present, skipping`);
    step.detail = 'already present';
    return manifest.version ?? null;
  }

  const downloadUrl = manifest.download;
  if (!downloadUrl) {
    console.error(`[quicksilver] Manifest for '${id}' has no download URL`);
    step.status = 'failed';
    step.error = 'manifest has no download URL';
    return null;
  }

  console.log(`[quicksilver] Downloading ${type} '${id}' from ${downloadUrl}`);
  await downloadAndExtract(downloadUrl, targetDir);
  console.log(`[quicksilver] Installed ${type}: ${id} v${manifest.version ?? '?'}`);
  step.detail = 'installed';
  return manifest.version ?? null;
}

async function installDevModules(step: StepStatus) {
  let entries: string[];
  try {
    entries = await readdir(DEV_MODULES_DIR);
  } catch {
    step.status = 'skipped';
    step.reason = '/dev-modules not mounted';
    return;
  }

  const installed: string[] = [];
  for (const entry of entries) {
    const src = join(DEV_MODULES_DIR, entry);
    const s = await stat(src).catch(() => null);
    if (!s?.isDirectory()) continue;

    const dst = join(DATA_DIR, 'Data', 'modules', entry);
    await mkdir(dst, { recursive: true });
    await cp(src, dst, { recursive: true, force: true });
    console.log(`[quicksilver] Installed dev module: ${entry}`);
    installed.push(entry);
  }
  step.installed = installed;
}

// Returns true if the world was newly created, false if it already existed.
async function createWorld(world: WorldConfig, systemVersion: string, version: FoundryVersion): Promise<boolean> {
  const worldDir = join(DATA_DIR, 'Data', 'worlds', world.id);
  const worldJsonPath = join(worldDir, 'world.json');

  if (await pathExists(worldJsonPath)) {
    console.log(`[quicksilver] World '${world.id}' already exists, skipping creation (config changes still apply)`);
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

function newDocStats(now: number) {
  return {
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
}

// Upsert world settings: existing docs (matched by setting key) are updated
// in place, new keys are inserted, and keys not present in the config are
// left untouched. Values that already match are not rewritten, so re-runs
// are no-ops. core.moduleConfiguration is special-cased: the configured map
// is merged over the existing one (config wins per module), so modules
// enabled in-app aren't disabled by re-provisioning.
async function upsertSettings(worldId: string, settings: Record<string, unknown>, step: StepStatus) {
  const dbPath = join(DATA_DIR, 'Data', 'worlds', worldId, 'data', 'settings');
  await mkdir(dbPath, { recursive: true });

  const db = new ClassicLevel(dbPath, { valueEncoding: 'utf8' });
  const now = Date.now();

  // Index existing settings docs by their setting key.
  interface SettingsDoc { key: string; value: string; _stats?: Record<string, unknown>; [k: string]: unknown }
  const existing = new Map<string, { dbKey: string; doc: SettingsDoc }>();
  for await (const [dbKey, raw] of db.iterator({ gt: '!settings!', lt: '!settings!\uffff' })) {
    try {
      const doc = JSON.parse(raw) as SettingsDoc;
      if (typeof doc?.key === 'string') existing.set(doc.key, { dbKey, doc });
    } catch { /* skip malformed entries */ }
  }

  let created = 0, updated = 0, unchanged = 0;
  const batch = db.batch();
  for (const [key, value] of Object.entries(settings)) {
    const prior = existing.get(key);
    let nextValue = value;
    if (key === 'core.moduleConfiguration' && prior) {
      try {
        const current: unknown = JSON.parse(prior.doc.value);
        if (
          current && typeof current === 'object' && !Array.isArray(current) &&
          value && typeof value === 'object' && !Array.isArray(value)
        ) {
          nextValue = { ...(current as Record<string, unknown>), ...(value as Record<string, unknown>) };
        }
      } catch { /* existing value unreadable — overwrite with config */ }
    }
    const storedValue = JSON.stringify(nextValue);

    if (prior) {
      if (prior.doc.value === storedValue) {
        unchanged++;
        continue;
      }
      prior.doc.value = storedValue;
      if (prior.doc._stats && typeof prior.doc._stats === 'object') prior.doc._stats.modifiedTime = now;
      batch.put(prior.dbKey, JSON.stringify(prior.doc));
      updated++;
    } else {
      const id = generateFoundryId();
      const doc = { key, user: null, value: storedValue, _id: id, _stats: newDocStats(now) };
      batch.put(`!settings!${id}`, JSON.stringify(doc));
      created++;
    }
  }
  await batch.write();
  await db.close();

  step.created = created;
  step.updated = updated;
  step.unchanged = unchanged;
  console.log(`[quicksilver] Settings for world '${worldId}': ${created} created, ${updated} updated, ${unchanged} unchanged`);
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

// Provisioning state kept alongside the data dir. Password hashes in the
// users DB are salted, so a configured password can't be compared against
// them directly — instead the fingerprint of the last *applied* config
// password is recorded per user. On re-runs, an unchanged config password is
// left alone (no DB churn, and an admin's in-app password change survives),
// while a changed config password is re-applied. The fingerprint is a
// change-detection aid, not an auth credential.
interface ProvisionState {
  version: number;
  worlds: Record<string, { userPasswords: Record<string, string> }>;
}

const STATE_FILENAME = '.quicksilver-provision-state.json';

function passwordFingerprint(name: string, password: string): string {
  return createHash('sha256').update(`${name}\0${password}`).digest('hex');
}

async function loadProvisionState(): Promise<ProvisionState> {
  try {
    const state = JSON.parse(await readFile(join(DATA_DIR, STATE_FILENAME), 'utf8')) as ProvisionState;
    if (state && typeof state === 'object' && state.worlds && typeof state.worlds === 'object') return state;
  } catch { /* absent or malformed — start fresh */ }
  return { version: 1, worlds: {} };
}

async function saveProvisionState(state: ProvisionState) {
  await writeFile(join(DATA_DIR, STATE_FILENAME), JSON.stringify(state, null, 2));
}

// Upsert world users, matched by name: missing users are created, existing
// ones have their role and password converged on the config, and users not
// in the config (including any created in-app) are left untouched.
async function upsertUsers(worldId: string, users: UserConfig[], step: StepStatus) {
  const dbPath = join(DATA_DIR, 'Data', 'worlds', worldId, 'data', 'users');
  await mkdir(dbPath, { recursive: true });

  const state = await loadProvisionState();
  const worldState = (state.worlds[worldId] ??= { userPasswords: {} });

  const db = new ClassicLevel(dbPath, { valueEncoding: 'utf8' });
  const now = Date.now();

  // Index existing user docs by name.
  interface UserDoc { name: string; role?: number; password?: string; passwordSalt?: string; _stats?: Record<string, unknown>; [k: string]: unknown }
  const existing = new Map<string, { dbKey: string; doc: UserDoc }>();
  for await (const [dbKey, raw] of db.iterator({ gt: '!users!', lt: '!users!\uffff' })) {
    try {
      const doc = JSON.parse(raw) as UserDoc;
      if (typeof doc?.name === 'string') existing.set(doc.name, { dbKey, doc });
    } catch { /* skip malformed entries */ }
  }

  let created = 0, updated = 0, unchanged = 0;
  const batch = db.batch();
  for (const user of users) {
    // Empty-string password when none configured — Foundry has no
    // passwordless join path, so a hash must always be stored.
    const password = user.password ?? '';
    const fingerprint = passwordFingerprint(user.name, password);
    const role = user.role ?? 4;
    const prior = existing.get(user.name);

    if (!prior) {
      const id = generateFoundryId();
      const doc: Record<string, unknown> = {
        name: user.name,
        role,
        _id: id,
        avatar: null,
        character: null,
        color: `#${randomBytes(3).toString('hex')}`,
        pronouns: '',
        hotbar: {},
        permissions: {},
        flags: {},
        _stats: newDocStats(now),
      };
      const { hash, salt } = await makePassword(password);
      doc.password = hash;
      doc.passwordSalt = salt;
      batch.put(`!users!${id}`, JSON.stringify(doc));
      worldState.userPasswords[user.name] = fingerprint;
      created++;
      continue;
    }

    let changed = false;
    if (prior.doc.role !== role) {
      prior.doc.role = role;
      changed = true;
    }
    if (worldState.userPasswords[user.name] !== fingerprint) {
      const { hash, salt } = await makePassword(password);
      prior.doc.password = hash;
      prior.doc.passwordSalt = salt;
      worldState.userPasswords[user.name] = fingerprint;
      changed = true;
    }
    if (changed) {
      if (prior.doc._stats && typeof prior.doc._stats === 'object') prior.doc._stats.modifiedTime = now;
      batch.put(prior.dbKey, JSON.stringify(prior.doc));
      updated++;
    } else {
      unchanged++;
    }
  }
  await batch.write();
  await db.close();
  await saveProvisionState(state);

  step.created = created;
  step.updated = updated;
  step.unchanged = unchanged;
  console.log(`[quicksilver] Users for world '${worldId}': ${created} created, ${updated} updated, ${unchanged} unchanged`);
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

main().catch(async err => {
  console.error('[quicksilver] Setup failed:', err);
  result.success = false;
  if (!result.error) result.error = err instanceof Error ? err.message : String(err);
  await writeResultFile();
  process.exit(1);
});
