import { ClassicLevel } from 'classic-level';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { createWriteStream } from 'fs';
import { mkdir, cp, readdir, stat, readFile, writeFile, rm, rename } from 'fs/promises';
import { join } from 'path';
import { DATA_DIR, CONFIG_PATH, ConfigError, pathExists, readConfigFile, writeFileAtomic, extractZip } from './common';
import { REDACTED, redactedSecretPaths } from './schema';
import { importSources, ImportConfig, importedWorldIds, listWorlds, stampWorlds, coreMigrationKeys, ImportedWorld } from './bootstrap';
import { hostname as osHostname } from 'os';
import { randomBytes, pbkdf2Sync, createHash } from 'crypto';

interface WorldConfig {
  id: string;
  // Needed only to create a world — an imported one supplies its own; createWorld enforces.
  title?: string;
  system?: string;
  description?: string;
}

interface PackageConfig {
  manifest: string;
  // Optional pin. The install fails when the manifest — or a package already on
  // disk — holds another version, so a generated config is reproducible.
  version?: string;
}

// A bundle from the foundry-module-bundler-server. Either `id` (resolved against
// `server`, default the public base) or a direct `manifest` URL. `token`/`tokenFile`
// carry an optional bearer token for private/paid bundles (tokenFile is docker-secret
// friendly — mirrors backup.ts `webhookUrlFile`).
interface BundleConfig {
  id?: string;
  server?: string;
  manifest?: string;
  token?: string;
  tokenFile?: string;
}

interface UserConfig {
  name: string;
  password?: string;
  role?: number; // 1=player, 2=trusted, 3=assistant GM, 4=GM (default)
  // Not a config key: only configFromImport sets it. The boot creates or resets
  // the user only while the provision state has no fingerprint for it.
  provisionOnce?: boolean;
}

// A world entry in the multi-world `worlds` array: the world fields plus
// optional per-world users/settings. Top-level `users`/`settings` apply to
// every world; per-world entries are merged over them (per-world wins on the
// same user name / setting key).
interface WorldEntryConfig extends WorldConfig {
  users?: UserConfig[];
  settings?: Record<string, unknown>;
}

interface Config {
  world?: WorldConfig;          // single-world shape (backward compatible)
  worlds?: WorldEntryConfig[];  // multi-world shape — takes precedence
  system?: PackageConfig;       // single system (backward compatible)
  systems?: PackageConfig[];    // additional systems (multi-world with mixed systems)
  modules?: PackageConfig[];
  bundles?: BundleConfig[];     // module bundles from the foundry-module-bundler-server
  settings?: Record<string, unknown>; // single-world: the world's settings; multi-world: applied to every world
  users?: UserConfig[];               // single-world: the world's users;    multi-world: applied to every world
}

// Normalize both config shapes into one list of fully-resolved world entries.
// Single-world (`world` + top-level users/settings) stays byte-compatible with
// the previous behavior; `worlds` distributes top-level users/settings to each
// entry with per-world overrides merged on top.
function resolveWorlds(config: Config): WorldEntryConfig[] {
  const mergeUsers = (base?: UserConfig[], override?: UserConfig[]): UserConfig[] | undefined => {
    if (!base?.length) return override;
    if (!override?.length) return base;
    const byName = new Map<string, UserConfig>();
    for (const u of base) byName.set(u.name, u);
    for (const u of override) byName.set(u.name, u); // per-world wins
    return [...byName.values()];
  };

  let entries: WorldEntryConfig[];
  if (config.worlds?.length) {
    entries = config.worlds.map(w => ({
      ...w,
      users: mergeUsers(config.users, w.users),
      settings: (config.settings || w.settings)
        ? { ...(config.settings ?? {}), ...(w.settings ?? {}) }
        : undefined,
    }));
  } else if (config.world) {
    entries = [{ ...config.world, users: config.users, settings: config.settings }];
  } else {
    throw new Error('config must contain a "world" object or a non-empty "worlds" array');
  }

  const seen = new Set<string>();
  for (const w of entries) {
    if (!w.id) throw new Error(`world entry is missing 'id': ${JSON.stringify({ title: w.title, system: w.system })}`);
    if (seen.has(w.id)) throw new Error(`duplicate world id in config: '${w.id}'`);
    seen.add(w.id);
  }
  return entries;
}

interface ManifestJson {
  id?: string;
  name?: string;
  version?: string;
  download?: string;
  [key: string]: unknown;
}

// The bundler-server returns a Foundry module.json wrapper whose
// relationships.requires[] name the bundle's members. Each member's `manifest`
// is itself a module-manifest URL. We consume this shape; we don't define it.
interface BundleMemberRequirement {
  id?: string;
  type?: string;
  manifest?: string;
  notes?: string;
  compatibility?: { verified?: string };
  [key: string]: unknown;
}

interface BundleManifestJson {
  id?: string;
  relationships?: { requires?: BundleMemberRequirement[] };
  [key: string]: unknown;
}

// A resolved bearer token plus the origin it may be sent to — never leaked to a
// different origin (e.g. github/foundryvtt.com) when installing bundle members.
interface BundleAuth {
  token: string;
  origin: string;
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

// Per-world step group in the result file — one entry per configured world.
interface WorldStepResult {
  id: string;
  world: StepStatus;
  settings: StepStatus | null;
  users: StepStatus | null;
}

// One entry per configured bundle, in config order. `modules[]` records a
// per-member StepStatus (same shape installPackage writes). `status` is 'failed'
// only when the bundle manifest itself couldn't be resolved/fetched — a failed
// member is recorded in `modules[]` (and folded into result.success) without
// failing the whole bundle. Additive to the v2 result contract.
interface BundleStepResult {
  status: 'pending' | 'ok' | 'skipped' | 'failed';
  id: string | null;
  server: string | null;
  manifest: string | null;
  modules: StepStatus[];
  error?: string;
  [key: string]: unknown;
}

interface SetupResult {
  version: number;
  startedAt: string;
  finishedAt: string | null;
  foundryVersion: string | null;
  configSource: 'file' | 'defaults' | 'import' | null;
  worldId: string | null;   // first configured world (compat mirror of worldIds[0])
  worldIds: string[];       // all configured worlds, in config order
  success: boolean;
  error: string | null;
  steps: {
    import: StepStatus | null;
    eula: StepStatus | null;
    stamp: StepStatus | null;
    // Canonical: one entry per configured system package (config `system` +
    // `systems[]`). `system` mirrors the first entry for v1 consumers.
    systems: StepStatus[];
    system: StepStatus | null;
    modules: StepStatus[];
    devModules: StepStatus | null;
    // One entry per configured bundle, in config order (additive v2 key).
    bundles: BundleStepResult[];
    // Canonical: one group per configured world. `world`/`settings`/`users`
    // mirror the first world's steps for v1 consumers.
    worlds: WorldStepResult[];
    world: StepStatus | null;
    settings: StepStatus | null;
    users: StepStatus | null;
  };
}

const RESULT_FILENAME = '.quicksilver-setup-result.json';

async function writeResultFile(result: SetupResult) {
  result.finishedAt = new Date().toISOString();
  const path = join(DATA_DIR, RESULT_FILENAME);
  try {
    await mkdir(DATA_DIR, { recursive: true });
    await writeFileAtomic(path, JSON.stringify(result, null, 2));
    console.log(`[quicksilver] Wrote setup result to ${path}`);
  } catch (err) {
    console.warn(`[quicksilver] Could not write setup result file: ${err}`);
  }
}

const EFFECTIVE_CONFIG_FILENAME = '.quicksilver-effective-config.json';

// The config of this boot, for `qsl config export`. It holds secrets, thus mode
// 0600, and it stays outside Data/, which Foundry serves. A user that lite
// provisioned itself is left out, so a boot from the export never makes a new
// GM with an empty password.
async function writeEffectiveConfig(config: Config) {
  const keep = <T extends { users?: UserConfig[] }>(entry: T): T => {
    if (!entry.users) return entry;
    const { users, ...rest } = entry;
    const kept = users.filter(u => !u.provisionOnce);
    return (kept.length ? { ...rest, users: kept } : rest) as T;
  };
  const effective: Config = keep({ ...config, ...(config.worlds && { worlds: config.worlds.map(keep) }) });
  const path = join(DATA_DIR, EFFECTIVE_CONFIG_FILENAME);
  try {
    await mkdir(DATA_DIR, { recursive: true });
    await writeFileAtomic(path, JSON.stringify(effective, null, 2) + '\n', 0o600);
  } catch (err) {
    console.warn(`[quicksilver] Could not write the effective config file: ${err}`);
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

// A world that a stamp would move past a core migration keeps its version, and
// the step fails. Without the migration table, no world is stamped.
async function stampManagedWorlds(step: StepStatus, version: FoundryVersion, ids: ReadonlySet<string>) {
  const keys = await coreMigrationKeys(FOUNDRY_APP_DIR);
  if (!keys) {
    step.warning = `Could not read the core migrations of Foundry ${version.full} (dist/migrations.mjs is missing or does not parse). World stamping is off.`;
    console.warn(`[quicksilver] ${step.warning}`);
  }
  const r = await stampWorlds(version.full, ids, keys);
  if (r.stamped.length) step.stamped = r.stamped;
  if (r.blocked.length) {
    step.status = 'failed';
    step.blocked = r.blocked;
    step.error = `Foundry ${version.full} has a core migration between the version of a world and ${version.full}: ${r.blocked.map(b => `'${b.id}' (${b.migration})`).join(', ')}. These worlds are not stamped.`;
    console.error(`[quicksilver] ${step.error}`);
  } else if (r.unchecked.length) {
    step.status = 'skipped';
    step.unchecked = r.unchecked;
  }
}

const normalizeLicense = (key: unknown) => typeof key === 'string' ? key.replace(/[\s-]/g, '').toUpperCase() : '';

async function signLicense(step: StepStatus) {
  const raw = normalizeLicense(process.env.FOUNDRY_LICENSE_KEY);
  if (!raw || !/^[A-Z0-9]{24}$/.test(raw)) {
    console.log('[quicksilver] FOUNDRY_LICENSE_KEY not set, skipping auto-sign (EULA click required on first run)');
    step.status = 'skipped';
    step.reason = 'no license key available';
    return;
  }

  const configDir = join(DATA_DIR, 'Config');
  const licensePath = join(configDir, 'license.json');
  const host = osHostname();

  try {
    const existing = JSON.parse(await readFile(licensePath, 'utf8'));
    // The signature is host-bound: a recreated container (new hostname) or a
    // changed key has to re-sign, or Foundry parks at the license screen.
    if (existing.signature && existing.host === host && normalizeLicense(existing.license) === raw) {
      console.log('[quicksilver] License already signed');
      step.detail = 'already signed';
      return;
    }
  } catch { /* file absent — proceed */ }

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
  await writeFileAtomic(licensePath, JSON.stringify({
    host,
    license: raw,
    version: '11.293',
    time: new Date().toISOString(),
    signature: data.signature,
  }, null, 2));
  console.log('[quicksilver] License signed and saved — Foundry will start without the EULA page');
}

// Provision the worlds already in the data dir when there's no config file: a
// world entry each, and their system installed where we have a default manifest.
// Only a world in the import record gets a passwordless GM, because nobody can
// recover its user passwords. The other worlds keep their users. A
// `foundryWorld` that is not on disk gets the default world entry.
function configFromImport(
  worlds: Pick<ImportedWorld, 'id' | 'title' | 'system'>[],
  version: FoundryVersion,
  imported: Set<string>,
  foundryWorld?: string,
): Config {
  const dnd5e = DEFAULT_SYSTEM_MANIFESTS[version.major] ?? DEFAULT_SYSTEM_MANIFESTS['13'];
  const systems: PackageConfig[] = [];
  for (const sys of new Set(worlds.map(w => w.system).filter(Boolean))) {
    if (sys === 'dnd5e') systems.push({ manifest: dnd5e });
    else console.warn(`[quicksilver] imported world uses system '${sys}' — add its manifest to foundry-config.json to install it`);
  }
  const entries: WorldEntryConfig[] = worlds.map(w => ({
    id: w.id,
    title: w.title || w.id,
    system: w.system || 'dnd5e',
    ...(imported.has(w.id) ? { users: [{ name: 'Gamemaster', provisionOnce: true }] } : {}),
  }));
  if (foundryWorld && !worlds.some(w => w.id === foundryWorld)) {
    entries.push({ id: foundryWorld, title: 'My World', system: 'dnd5e' });
    if (!systems.some(s => s.manifest === dnd5e)) systems.push({ manifest: dnd5e });
  }
  return { worlds: entries, systems };
}

async function main() {
  const result: SetupResult = {
    version: 2,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    foundryVersion: null,
    configSource: null,
    worldId: null,
    worldIds: [],
    success: false,
    error: null,
    steps: { import: null, eula: null, stamp: null, systems: [], system: null, modules: [], devModules: null, bundles: [], worlds: [], world: null, settings: null, users: null },
  };

  let effective: Config | null = null;
  try {
    // First, so a malformed config fails the boot on its own error instead of
    // partway through the import.
    const fileConfig = await readConfigFile();
    // A pasted export must not set a password to the placeholder text.
    const redacted = redactedSecretPaths(fileConfig);
    if (redacted.length) {
      throw new ConfigError(redacted.map(p => `${p} is '${REDACTED}'. Put the real value back, or remove the key.`).join('\n'));
    }

    const version = await detectFoundryVersion();
    result.foundryVersion = version.full;
    console.log(`[quicksilver] Setting up Foundry data at ${DATA_DIR} (Foundry v${version.full})`);

    result.steps.eula = { status: 'pending' };
    await recordStep(result.steps.eula, () => signLicense(result.steps.eula!));

    result.steps.import = { status: 'pending' };
    const imported = await recordStep(result.steps.import, () => importSources(version.full, fileConfig as ImportConfig | null));
    if (imported.worlds.length) result.steps.import.detail = `imported ${imported.worlds.map(w => w.id).join(', ')}`;
    // A failed source does not stop the boot. The next boot imports it again.
    if (imported.failed.length) {
      result.steps.import.status = 'failed';
      result.steps.import.failedSources = imported.failed;
      result.steps.import.error = `import of ${imported.failed.map(f => `'${f.source}'`).join(', ')} failed; the next boot tries again`;
    }

    // FOUNDRY_WORLD env var (set by the compose file) is used as fallback world id
    // so the default world matches what felddy will try to auto-launch.
    const defaultWorldId = (process.env.FOUNDRY_WORLD ?? 'world').trim();

    let config: Config;
    // Without a config, converge on every world in the data dir — not just this
    // boot's imports — so a recreated container re-provisions instead of adding
    // a stray default world.
    const diskWorlds = fileConfig ? [] : await listWorlds();
    if (fileConfig) {
      config = fileConfig as Config;
      result.configSource = 'file';
    } else if (diskWorlds.length > 0) {
      console.log(`[quicksilver] No config file — provisioning ${diskWorlds.length} world(s) in the data dir`);
      result.configSource = 'import';
      config = configFromImport(diskWorlds, version, await importedWorldIds(), process.env.FOUNDRY_WORLD?.trim() || undefined);
    } else {
      console.log(`[quicksilver] No config file at ${CONFIG_PATH}, using defaults`);
      result.configSource = 'defaults';
      config = {
        world: { id: defaultWorldId, title: 'My World', system: 'dnd5e' },
        system: { manifest: DEFAULT_SYSTEM_MANIFESTS[version.major] ?? DEFAULT_SYSTEM_MANIFESTS['13'] },
        settings: { 'core.nue.shownTips': true },
      };
    }
    effective = config;
    const worlds = resolveWorlds(config);
    result.worldIds = worlds.map(w => w.id);
    result.worldId = worlds[0].id;

    // Stamp only the worlds that lite manages: the imported worlds, the worlds
    // in a config file, and FOUNDRY_WORLD. Without a config, lite also manages
    // the default world, because lite made it.
    const stampIds = await importedWorldIds();
    if (result.configSource === 'file') for (const w of worlds) stampIds.add(w.id);
    else if (worlds.some(w => w.id === defaultWorldId)) stampIds.add(defaultWorldId);
    const envWorld = process.env.FOUNDRY_WORLD?.trim();
    if (envWorld) stampIds.add(envWorld);
    result.steps.stamp = { status: 'pending' };
    await recordStep(result.steps.stamp, () => stampManagedWorlds(result.steps.stamp!, version, stampIds));

    // Systems are installed instance-wide (Data/systems is shared by every
    // world). Installed versions are tracked by system id so each world.json
    // can record the version of ITS system.
    const systemConfigs = [
      ...(config.system?.manifest ? [config.system] : []),
      ...(config.systems ?? []),
    ];
    const systemVersions: Record<string, string> = {};
    for (const sys of systemConfigs) {
      const step: StepStatus = { status: 'pending', manifest: sys.manifest };
      result.steps.systems.push(step);
      const installedVersion = await recordStep(step, () => installPackage(sys, 'system', step));
      if (typeof step.id === 'string' && installedVersion) systemVersions[step.id] = installedVersion;
    }
    result.steps.system = result.steps.systems[0] ?? null;

    for (const mod of config.modules ?? []) {
      const step: StepStatus = { status: 'pending', manifest: mod.manifest };
      result.steps.modules.push(step);
      await recordStep(step, () => installPackage(mod, 'module', step));
    }

    result.steps.devModules = { status: 'pending' };
    await recordStep(result.steps.devModules, () => installDevModules(result.steps.devModules!));

    // Bundles after modules so explicitly-listed modules win the dedupe (a member
    // whose Data/modules/<id> dir already exists is skipped by installPackage), and
    // before worlds so world creation still runs last.
    for (const bundle of config.bundles ?? []) {
      const entry: BundleStepResult = { status: 'pending', id: bundle.id ?? null, server: null, manifest: null, modules: [] };
      result.steps.bundles.push(entry);
      await installBundle(bundle, entry);
    }

    // When exactly one system is configured, worlds fall back to its version
    // even if the ids don't line up — the pre-multi-world behavior.
    const soleSystemVersion = systemConfigs.length === 1 ? Object.values(systemVersions)[0] : undefined;

    for (const world of worlds) {
      const worldSteps: WorldStepResult = {
        id: world.id,
        world: { status: 'pending' },
        settings: null,
        users: null,
      };
      result.steps.worlds.push(worldSteps);

      const systemVersion = (world.system ? systemVersions[world.system] : undefined) ?? soleSystemVersion ?? '0';
      const created = await recordStep(worldSteps.world, () => createWorld(world, systemVersion, version));
      worldSteps.world.action = created ? 'created' : 'updated';

      // Users and settings are upserted on every run — on a fresh world this
      // seeds them, on an existing world it applies config changes (new entries
      // added, changed values updated, everything else left untouched), so
      // re-provisioning an already-created world converges on the config
      // instead of being skipped.
      if (world.users && world.users.length > 0) {
        const step: StepStatus = { status: 'pending' };
        worldSteps.users = step;
        await recordStep(step, () => upsertUsers(world.id, world.users!, step));
      }
      if (world.settings && Object.keys(world.settings).length > 0) {
        const step: StepStatus = { status: 'pending' };
        worldSteps.settings = step;
        await recordStep(step, () => upsertSettings(world.id, world.settings!, step));
      }
    }

    // v1 compat mirrors: first world's steps under the old flat keys.
    result.steps.world = result.steps.worlds[0]?.world ?? null;
    result.steps.settings = result.steps.worlds[0]?.settings ?? null;
    result.steps.users = result.steps.worlds[0]?.users ?? null;

    // Overall success means every recorded step succeeded — non-fatal step
    // failures (e.g. an unreachable module manifest) don't abort setup, but an
    // orchestrator verifying provisioning must still be able to see them.
    // Enumerated explicitly (not Object.entries) so the v1 compat mirrors
    // (system/world/settings/users) aren't double-counted.
    const flatSteps: Array<{ name: string; step: StepStatus }> = [
      ...(result.steps.eula ? [{ name: 'eula', step: result.steps.eula }] : []),
      ...(result.steps.import ? [{ name: 'import', step: result.steps.import }] : []),
      ...(result.steps.stamp ? [{ name: 'stamp', step: result.steps.stamp }] : []),
      ...result.steps.systems.map(step => ({ name: 'system', step })),
      ...result.steps.modules.map(step => ({ name: 'module', step })),
      ...(result.steps.devModules ? [{ name: 'devModules', step: result.steps.devModules }] : []),
      ...result.steps.bundles.flatMap(b => [
        { name: `bundle:${b.id ?? b.manifest}`, step: b },
        ...b.modules.map(step => ({ name: `bundle-module:${typeof step.id === 'string' ? step.id : (b.id ?? '?')}`, step })),
      ]),
      ...result.steps.worlds.flatMap(w => [
        { name: `world:${w.id}`, step: w.world },
        ...(w.settings ? [{ name: `settings:${w.id}`, step: w.settings }] : []),
        ...(w.users ? [{ name: `users:${w.id}`, step: w.users }] : []),
      ]),
    ];
    const failed = flatSteps.filter(({ step }) => step.status === 'failed');
    result.success = failed.length === 0;
    if (!result.success) {
      result.error = `step(s) failed: ${failed.map(f => f.name).join(', ')}`;
    }
    await writeEffectiveConfig(config);
    await writeResultFile(result);

    console.log('[quicksilver] Setup complete');
    return result;
  } catch (err) {
    console.error('[quicksilver] Setup failed:', err);
    result.success = false;
    if (!result.error) result.error = err instanceof Error ? err.message : String(err);
    if (effective) await writeEffectiveConfig(effective);
    await writeResultFile(result);
    throw err;
  }
}

// Authorization header for a bundle-gated fetch, but only when `url` is on the
// same origin as the bundle server — so a token is never leaked to a member's
// github/foundryvtt.com manifest or download URL.
function bundleAuthHeaders(auth: BundleAuth | undefined, url: string): Record<string, string> | undefined {
  if (!auth) return undefined;
  try {
    if (new URL(url).origin === auth.origin) return { Authorization: `Bearer ${auth.token}` };
  } catch { /* malformed url — send no header */ }
  return undefined;
}

// Every outbound fetch goes through here so the bundleAuthHeaders same-origin
// guard can't be forgotten at a new call site. Throws on a non-2xx response.
async function fetchWithAuth(url: string, auth?: BundleAuth): Promise<Response> {
  const headers = bundleAuthHeaders(auth, url);
  const res = await fetch(url, headers ? { headers } : undefined);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

// The version a package on disk declares, or null when its manifest is unreadable.
async function installedVersionOf(dir: string, type: 'system' | 'module'): Promise<string | null> {
  return readFile(join(dir, `${type}.json`), 'utf8')
    .then(JSON.parse)
    .then((j: { version?: unknown }) => j.version != null ? String(j.version) : null)
    .catch(() => null);
}

function failPin(step: StepStatus, msg: string): null {
  console.error(`[quicksilver] package '${step.id}': ${msg}`);
  step.status = 'failed';
  step.error = msg;
  return null;
}

async function installPackage(pkg: PackageConfig, type: 'system' | 'module', step: StepStatus, auth?: BundleAuth): Promise<string | null> {
  const manifestUrl = pkg.manifest;
  console.log(`[quicksilver] Fetching ${type} manifest: ${manifestUrl}`);
  let manifest: ManifestJson;
  try {
    manifest = (await (await fetchWithAuth(manifestUrl, auth)).json()) as ManifestJson;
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
  // `id` becomes a path component under Data/ — reject anything that isn't a
  // plain Foundry package id so a hostile manifest (e.g. from a bundle server)
  // can't traverse outside it with `..` or path separators.
  if (typeof id !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(id) || id === '.' || id === '..') {
    console.error(`[quicksilver] Manifest has an invalid package id: ${manifestUrl}`);
    step.status = 'failed';
    step.error = 'invalid package id';
    return null;
  }
  step.id = id;
  step.version = manifest.version ?? null;

  const subDir = type === 'system' ? 'systems' : 'modules';
  const targetDir = join(DATA_DIR, 'Data', subDir, id);

  if (await pathExists(targetDir)) {
    // A pin is checked against what is on disk, not against the manifest — the
    // installed copy is what the world will run.
    let installed: string | null = null;
    if (pkg.version) {
      installed = await installedVersionOf(targetDir, type);
      step.version = installed;
      if (installed !== pkg.version) return failPin(step, `pinned v${pkg.version} but v${installed ?? '?'} is already installed`);
    }
    console.log(`[quicksilver] ${type} '${id}' already present, skipping`);
    step.detail = 'already present';
    return installed ?? manifest.version ?? null;
  }

  // A manifest URL resolves to whatever version it holds today, so a pin that no
  // longer matches fails rather than installing something else quietly.
  if (pkg.version && manifest.version !== pkg.version) {
    return failPin(step, `pinned v${pkg.version} but the manifest resolves to v${manifest.version ?? '?'}`);
  }

  const downloadUrl = manifest.download;
  if (!downloadUrl) {
    console.error(`[quicksilver] Manifest for '${id}' has no download URL`);
    step.status = 'failed';
    step.error = 'manifest has no download URL';
    return null;
  }

  console.log(`[quicksilver] Downloading ${type} '${id}' from ${downloadUrl}`);
  try {
    await downloadAndExtract(downloadUrl, targetDir, auth);
  } catch (err) {
    // A failed system download stays fatal (its worlds can't be created), but a
    // failed module download is recorded and skipped like every other module
    // failure — a yanked release shouldn't keep the whole server from booting.
    if (type === 'system') throw err;
    console.error(`[quicksilver] Failed to download module '${id}': ${err}`);
    step.status = 'failed';
    step.error = `download failed: ${err instanceof Error ? err.message : String(err)}`;
    return null;
  }
  console.log(`[quicksilver] Installed ${type}: ${id} v${manifest.version ?? '?'}`);
  step.detail = 'installed';
  return manifest.version ?? null;
}

const DEFAULT_BUNDLE_SERVER = 'https://foundry-module-bundler.fly.dev';

// A bundle either names an `id` (resolved against `server`, default the public
// base) → <server>/bundle/<id>/manifest, or gives a direct `manifest` URL.
function resolveBundleManifestUrl(bundle: BundleConfig): { manifest: string; server: string | null } {
  if (bundle.manifest) return { manifest: bundle.manifest, server: null };
  if (bundle.id) {
    const server = (bundle.server ?? DEFAULT_BUNDLE_SERVER).replace(/\/+$/, '');
    return { manifest: `${server}/bundle/${bundle.id}/manifest`, server };
  }
  throw new Error('bundle entry needs an "id" or a "manifest" URL');
}

// Bearer token from `tokenFile` (docker-secret friendly — mirrors backup.ts
// resolveWebhookUrl) or inline `token`. Trailing whitespace/newlines stripped.
async function resolveBundleToken(bundle: BundleConfig): Promise<string> {
  if (bundle.tokenFile) {
    try {
      return (await readFile(bundle.tokenFile, 'utf8')).trim();
    } catch (err) {
      console.warn(`[quicksilver] Could not read bundle tokenFile ${bundle.tokenFile}: ${err}`);
      return '';
    }
  }
  return (bundle.token ?? '').trim();
}

// Install every module member of a bundle. Fetches the bundle manifest, then runs
// the same installPackage logic on each relationships.requires[] entry with
// type==="module" (the wrapper module itself is never installed). A member that
// fails (e.g. a premium member needing the operator's own Foundry auth) is
// recorded and skipped, not aborted. Members already present — an explicit
// module, a dev module, or an earlier bundle's member — are skipped by
// installPackage, so first install wins on both presence and version.
async function installBundle(bundle: BundleConfig, entry: BundleStepResult) {
  let manifestUrl: string;
  try {
    const resolved = resolveBundleManifestUrl(bundle);
    manifestUrl = resolved.manifest;
    entry.manifest = resolved.manifest;
    entry.server = resolved.server;
  } catch (err) {
    entry.status = 'failed';
    entry.error = err instanceof Error ? err.message : String(err);
    return;
  }

  const token = await resolveBundleToken(bundle);
  let auth: BundleAuth | undefined;
  if (token) {
    try {
      auth = { token, origin: new URL(manifestUrl).origin };
    } catch { /* bad manifest url — the fetch below reports it */ }
  }

  console.log(`[quicksilver] Fetching bundle manifest: ${manifestUrl}`);
  let manifest: BundleManifestJson;
  try {
    manifest = (await (await fetchWithAuth(manifestUrl, auth)).json()) as BundleManifestJson;
  } catch (err) {
    console.error(`[quicksilver] Failed to fetch bundle manifest ${manifestUrl}: ${err}`);
    entry.status = 'failed';
    entry.error = `failed to fetch bundle manifest: ${err instanceof Error ? err.message : String(err)}`;
    return;
  }

  const members = (manifest.relationships?.requires ?? [])
    .filter((r): r is BundleMemberRequirement & { manifest: string } => r.type === 'module' && typeof r.manifest === 'string');
  console.log(`[quicksilver] Bundle ${entry.id ?? manifestUrl}: installing ${members.length} module member(s)`);

  for (const member of members) {
    const step: StepStatus = { status: 'pending', manifest: member.manifest };
    entry.modules.push(step);
    await recordStep(step, () => installPackage({ manifest: member.manifest }, 'module', step, auth));
  }
  entry.status = 'ok';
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
// world.json metadata (coreVersion/compatibility/systemVersion) is written once
// here at creation and is not reconciled on later runs — only settings and users
// converge on the config after that.
async function createWorld(world: WorldConfig, systemVersion: string, version: FoundryVersion): Promise<boolean> {
  const worldDir = join(DATA_DIR, 'Data', 'worlds', world.id);
  const worldJsonPath = join(worldDir, 'world.json');

  if (await pathExists(worldJsonPath)) {
    console.log(`[quicksilver] World '${world.id}' already exists, skipping creation (config changes still apply)`);
    return false;
  }

  if (!world.title || !world.system) {
    const missing = [!world.title && 'title', !world.system && 'system'].filter(Boolean).join('/');
    throw new Error(`world '${world.id}' does not exist and can't be created — config entry is missing ${missing}`);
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

// Only an absent file gives an empty state. A file that does not parse throws:
// an empty state would reset each provisionOnce user that has a password.
async function loadProvisionState(): Promise<ProvisionState> {
  let raw: string;
  try {
    raw = await readFile(join(DATA_DIR, STATE_FILENAME), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, worlds: {} };
    throw err;
  }
  let state: ProvisionState | null = null;
  try { state = JSON.parse(raw) as ProvisionState; } catch { /* reported below */ }
  if (state && typeof state === 'object' && state.worlds && typeof state.worlds === 'object') return state;
  throw new Error(`${STATE_FILENAME} is not a valid provision state. Users are not changed. Repair the file. If you remove it, each imported Gamemaster gets an empty password again.`);
}

async function saveProvisionState(state: ProvisionState) {
  await writeFileAtomic(join(DATA_DIR, STATE_FILENAME), JSON.stringify(state, null, 2));
}

// Upsert world users by name: create each missing user, and leave users not
// in the config (including any created in-app) as they are. An existing user
// gets the config password when that password changes. Its role changes only
// when the config sets `role` or when the password resets. A `provisionOnce`
// user that has a fingerprint stays as it is, also after a rename or delete
// in Foundry.
async function upsertUsers(worldId: string, users: UserConfig[], step: StepStatus) {
  let state: ProvisionState;
  try {
    state = await loadProvisionState();
  } catch (err) {
    step.status = 'failed';
    step.error = err instanceof Error ? err.message : String(err);
    console.error(`[quicksilver] Users for world '${worldId}': ${step.error}`);
    return;
  }

  const dbPath = join(DATA_DIR, 'Data', 'worlds', worldId, 'data', 'users');
  await mkdir(dbPath, { recursive: true });

  const worldState = (state.worlds[worldId] ??= { userPasswords: {} });

  const db = new ClassicLevel(dbPath, { valueEncoding: 'utf8' });
  const now = Date.now();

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
    const prior = existing.get(user.name);
    if (user.provisionOnce && worldState.userPasswords[user.name] !== undefined) {
      unchanged++;
      continue;
    }

    if (!prior) {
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
    const reset = worldState.userPasswords[user.name] !== fingerprint;
    if (reset) {
      const { hash, salt } = await makePassword(password);
      prior.doc.password = hash;
      prior.doc.passwordSalt = salt;
      worldState.userPasswords[user.name] = fingerprint;
      changed = true;
    }
    const role = user.role ?? (reset ? 4 : undefined);
    if (role !== undefined && prior.doc.role !== role) {
      prior.doc.role = role;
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

async function downloadAndExtract(url: string, targetDir: string, auth?: BundleAuth) {
  const tmpDir = `${targetDir}.tmp`;
  const tmpZip = `${targetDir}.tmp.zip`;
  await mkdir(tmpDir, { recursive: true });

  try {
    const res = await fetchWithAuth(url, auth).catch((err: unknown) => {
      throw new Error(`Failed to download ${url}: ${err instanceof Error ? err.message : String(err)}`);
    });

    // Buffer to a file so extractZip can read the central directory.
    const nodeStream = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
    await pipeline(nodeStream, createWriteStream(tmpZip));
    await extractZip(tmpZip, tmpDir);

    // Zip may extract to a subdirectory (e.g. dnd5e/) — find where manifest lives.
    // rename() is atomic (tmpDir is a sibling of targetDir), so an interrupted
    // install never leaves a partial targetDir that later runs treat as present.
    const manifestDir = await findManifestDir(tmpDir);
    await mkdir(join(targetDir, '..'), { recursive: true });
    await rename(manifestDir, targetDir);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(tmpZip, { force: true }).catch(() => undefined);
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

if (require.main === module) {
  main().catch(() => process.exit(1));
}

export { main, installPackage, resolveBundleManifestUrl, resolveBundleToken, bundleAuthHeaders, configFromImport, DEFAULT_SYSTEM_MANIFESTS, EFFECTIVE_CONFIG_FILENAME, detectFoundryVersion };
export type { Config, BundleConfig, BundleStepResult, SetupResult };
