// Import an existing Foundry setup so a user can switch to quicksilvervtt-lite
// with no manual steps. Sources are mounted read-only at /import — a bare world
// (zip or dir, e.g. an export from The Forge) or a full install/data dir. Worlds
// land in Data/worlds/<id>, reconciled against the target build and stamped to it;
// a full source brings its systems, modules and the rest of Data/ along too.
// Runs once per source (fingerprinted); never overwrites a world.

import { ClassicLevel } from 'classic-level';
import { mkdir, rm, rename, cp, readdir, readFile, writeFile, stat, realpath } from 'fs/promises';
import { join, basename, dirname } from 'path';
import { DATA_DIR, pathExists, extractZip, readConfigFile } from './common';

const IMPORT_DIR = process.env.QUICKSILVER_IMPORT ?? '/import';
const WORLDS_DIR = join(DATA_DIR, 'Data', 'worlds');
const STATE_PATH = join(DATA_DIR, '.quicksilver-import-state.json');
const STAGING_DIR = join(DATA_DIR, '.import-staging');

interface WorldJson { id?: string; title?: string; system?: string }
export interface ImportedWorld { id: string; title: string; system: string; source: string }
export interface ImportResult { worlds: ImportedWorld[]; skipped: string[] }

interface ImportState { sources: Record<string, { at: string; worlds: string[] }> }

async function loadState(): Promise<ImportState> {
  try { return JSON.parse(await readFile(STATE_PATH, 'utf8')) as ImportState; }
  catch { return { sources: {} }; }
}

async function saveState(state: ImportState): Promise<void> {
  const tmp = `${STATE_PATH}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2));
  await rename(tmp, STATE_PATH);
}

// Changes when the archive/dir changes, so a mount left in place imports once but
// a replaced file re-imports.
async function fingerprint(path: string): Promise<string> {
  const s = await stat(path);
  return `${basename(path)}:${s.size}:${Math.round(s.mtimeMs)}`;
}

// World dirs inside a staged tree: the root itself, an immediate child, or a
// worlds/ (or Data/worlds/) collection — covering a bare world dir, a Forge zip
// (world nested under its id), and a copied data tree.
async function findWorldDirs(root: string): Promise<string[]> {
  const isWorld = (d: string) => pathExists(join(d, 'world.json'));
  if (await isWorld(root)) return [root];
  const found = new Set<string>();
  for (const rel of ['.', 'worlds', join('Data', 'worlds')]) {
    const base = join(root, rel);
    for (const e of await readdir(base, { withFileTypes: true }).catch(() => [])) {
      if (e.isDirectory() && await isWorld(join(base, e.name))) found.add(join(base, e.name));
    }
  }
  return [...found];
}

async function placeWorld(srcDir: string, source: string, viaRename: boolean): Promise<{ world: ImportedWorld; placed: boolean }> {
  const wj = JSON.parse(await readFile(join(srcDir, 'world.json'), 'utf8')) as WorldJson;
  const id = typeof wj.id === 'string' && /^[A-Za-z0-9_.-]+$/.test(wj.id) ? wj.id : basename(srcDir);
  const world: ImportedWorld = { id, title: wj.title ?? id, system: wj.system ?? '', source };
  const dest = join(WORLDS_DIR, id);
  if (await pathExists(dest) && (await readdir(dest).catch(() => [] as string[])).length) {
    console.log(`[quicksilver] world '${id}' already present — not overwriting`);
    return { world, placed: false };
  }
  await mkdir(WORLDS_DIR, { recursive: true });
  if (viaRename) {
    await rename(srcDir, dest);
  } else {
    // Copy through a sibling .partial then rename, so an interrupted copy can't
    // leave a half-written world the next run treats as already present.
    const partial = `${dest}.partial`;
    await rm(partial, { recursive: true, force: true }).catch(() => undefined);
    await cp(srcDir, partial, { recursive: true });
    await rename(partial, dest);
  }
  console.log(`[quicksilver] imported world '${id}'`);
  return { world, placed: true };
}

// Foundry won't auto-launch a world whose recorded build predates the running one
// (createWorld stamps for the same reason), so bump every world up to it on each
// boot — same generation only, never a downgrade, leaving real migrations to Foundry.
export async function stampWorlds(target: string): Promise<void> {
  for (const e of await readdir(WORLDS_DIR, { withFileTypes: true }).catch(() => [])) {
    if (e.isDirectory()) await stampWorldCoreVersion(join(WORLDS_DIR, e.name), target);
  }
}

async function stampWorldCoreVersion(worldDir: string, target: string): Promise<void> {
  const path = join(worldDir, 'world.json');
  let wj: Record<string, unknown>;
  try { wj = JSON.parse(await readFile(path, 'utf8')); } catch { return; }
  const core = typeof wj.coreVersion === 'string' ? wj.coreVersion : null;
  if (!core || core === target) return;
  if (majorOf(core) !== majorOf(target) || cmpVersion(target, core) < 0) return;
  wj.coreVersion = target;
  const compat = wj.compatibility && typeof wj.compatibility === 'object' && !Array.isArray(wj.compatibility)
    ? wj.compatibility as Record<string, unknown> : {};
  compat.verified = target;
  wj.compatibility = compat;
  await writeFile(path, JSON.stringify(wj, null, 2));
  console.log(`[quicksilver] stamped world '${typeof wj.id === 'string' ? wj.id : basename(worldDir)}' to Foundry ${target} (was ${core})`);
}

// Worlds already in the data dir, for provisioning without a config file.
export async function listWorlds(): Promise<Pick<ImportedWorld, 'id' | 'title' | 'system'>[]> {
  const out: Pick<ImportedWorld, 'id' | 'title' | 'system'>[] = [];
  for (const e of await readdir(WORLDS_DIR, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory()) continue;
    const wj = await readFile(join(WORLDS_DIR, e.name, 'world.json'), 'utf8').then(JSON.parse).catch(() => null) as WorldJson | null;
    if (typeof wj?.id === 'string') out.push({ id: wj.id, title: wj.title ?? wj.id, system: wj.system ?? '' });
  }
  return out;
}

const FORGE_RE = /https?:\/\/assets\.forge-vtt\.com\/[^\s"'`\\)]+/g;

// URL path under assets/forge/, sanitized so it can't escape the world dir.
function forgeLocalPath(url: string): string {
  const p = decodeURIComponent(new URL(url).pathname).replace(/^\/+/, '');
  return p.split('/').filter(s => s && s !== '.' && s !== '..').join('/');
}

function collectForgeUrls(node: unknown, out: Set<string>): void {
  if (typeof node === 'string') { const m = node.match(FORGE_RE); if (m) for (const u of m) out.add(u); }
  else if (Array.isArray(node)) for (const n of node) collectForgeUrls(n, out);
  else if (node && typeof node === 'object') for (const v of Object.values(node)) collectForgeUrls(v, out);
}

function rewriteNode(node: unknown, map: Map<string, string>): unknown {
  if (typeof node === 'string') return node.replace(FORGE_RE, u => map.get(u) ?? u);
  if (Array.isArray(node)) return node.map(n => rewriteNode(n, map));
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) out[k] = rewriteNode(v, map);
    return out;
  }
  return node;
}

// data/* and packs/* LevelDB stores (dirs carrying a CURRENT marker).
async function levelStores(worldDir: string): Promise<string[]> {
  const out: string[] = [];
  for (const sub of ['data', 'packs']) {
    const base = join(worldDir, sub);
    for (const e of await readdir(base, { withFileTypes: true }).catch(() => [])) {
      const dir = join(base, e.name);
      if (e.isDirectory() && await pathExists(join(dir, 'CURRENT'))) out.push(dir);
    }
  }
  return out;
}

async function fetchAsset(url: string, worldDir: string, worldId: string, cache: Map<string, string | null>): Promise<string | null> {
  const hit = cache.get(url);
  if (hit !== undefined) return hit;
  let ref: string | null = null;
  try {
    const rel = forgeLocalPath(url);
    const res = rel ? await fetch(url) : null;
    if (res?.ok) {
      const dest = join(worldDir, 'assets', 'forge', rel);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, Buffer.from(await res.arrayBuffer()));
      ref = `worlds/${worldId}/assets/forge/${rel}`;
    }
  } catch { /* unreachable asset — keep the remote url */ }
  cache.set(url, ref);
  return ref;
}

// Download the world's remote The Forge assets into assets/forge/ and rewrite the
// LevelDB references to the local copies, so the world renders without a Forge
// account. Assets that can't be fetched keep their original URL.
export async function rewriteForgeAssets(worldDir: string, worldId: string): Promise<{ assets: number; docs: number; failed: number }> {
  const cache = new Map<string, string | null>();
  let docs = 0;
  for (const store of await levelStores(worldDir)) {
    const db = new ClassicLevel(store, { valueEncoding: 'utf8' });
    try {
      const updates: [string, string][] = [];
      for await (const [key, raw] of db.iterator()) {
        let doc: unknown;
        try { doc = JSON.parse(raw); } catch { continue; }
        const urls = new Set<string>();
        collectForgeUrls(doc, urls);
        if (!urls.size) continue;
        const map = new Map<string, string>();
        for (const url of urls) {
          const ref = await fetchAsset(url, worldDir, worldId, cache);
          if (ref) map.set(url, ref);
        }
        if (map.size) updates.push([key, JSON.stringify(rewriteNode(doc, map))]);
      }
      for (const [k, v] of updates) await db.put(k, v);
      docs += updates.length;
    } finally {
      await db.close();
    }
  }
  let assets = 0, failed = 0;
  for (const ref of cache.values()) ref ? assets++ : failed++;
  return { assets, docs, failed };
}

// Forge asset localization is on by default; opt out to keep the remote URLs.
async function keepRemoteAssets(): Promise<boolean> {
  const cfg = await readConfigFile() as { import?: { rewriteForgeAssets?: boolean } } | null;
  return cfg?.import?.rewriteForgeAssets === false || !!process.env.QUICKSILVER_KEEP_REMOTE_ASSETS;
}

// Best-effort: a fetch or DB error while localizing must never fail the import.
async function localizeWorld(worldId: string): Promise<void> {
  try {
    const r = await rewriteForgeAssets(join(WORLDS_DIR, worldId), worldId);
    if (r.assets || r.failed) {
      console.log(`[quicksilver] localized ${r.assets} Forge asset(s) in ${r.docs} doc(s)${r.failed ? `; ${r.failed} unreachable, left remote` : ''}`);
    }
  } catch (err) {
    console.warn(`[quicksilver] Forge asset localization for '${worldId}' failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface EnvPackage { kind: 'system' | 'module'; id: string; version: string; minimum: string | null; dir: string }

class EnvironmentConflict extends Error {}

function versionParts(v: string): number[] { return String(v).split(/[.+-]/).map(n => parseInt(n, 10) || 0); }
function cmpVersion(a: string, b: string): number {
  const pa = versionParts(a), pb = versionParts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] ?? 0) - (pb[i] ?? 0); if (d) return Math.sign(d); }
  return 0;
}
const majorOf = (v: string): number => versionParts(v)[0] ?? 0;

// The dir holding worlds/modules/systems — the source itself or its Data/ — or
// null when the source is a bare world.
async function findDataRoot(root: string): Promise<string | null> {
  for (const cand of [root, join(root, 'Data')]) {
    for (const sub of ['modules', 'systems', 'worlds']) {
      if (await pathExists(join(cand, sub))) return cand;
    }
  }
  return null;
}

// Installed systems and modules, read from each package's own manifest.
async function readPackages(dataRoot: string): Promise<EnvPackage[]> {
  const out: EnvPackage[] = [];
  for (const kind of ['system', 'module'] as const) {
    const base = join(dataRoot, kind === 'system' ? 'systems' : 'modules');
    for (const e of await readdir(base, { withFileTypes: true }).catch(() => [])) {
      let dir = join(base, e.name);
      if (!e.isDirectory()) {
        // Dev installs symlink packages at their checkouts; follow the link if
        // its target is reachable (i.e. mounted into the container too). Only
        // the package dir itself is resolved — links inside it copy verbatim,
        // so a checkout's broken node_modules links can't fail the copy.
        if (!e.isSymbolicLink()) continue;
        const s = await stat(dir).catch(() => null);
        if (!s?.isDirectory()) {
          console.warn(`[quicksilver] ${kind} '${e.name}' is a symlink whose target isn't reachable here — mount the target or copy it into the source`);
          continue;
        }
        dir = await realpath(dir).catch(() => dir);
      }
      const j = await readFile(join(dir, `${kind}.json`), 'utf8').then(JSON.parse).catch(() => null);
      const id = j?.id ?? j?.name;
      // id becomes a path component under Data/ — same rule as installPackage.
      if (typeof id !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(id) || id === '.' || id === '..') {
        if (id) console.warn(`[quicksilver] ${kind} at '${dir}' has an unusable id, skipping`);
        continue;
      }
      const min = j.compatibility?.minimum;
      out.push({ kind, id, version: String(j.version ?? '0'), minimum: min != null ? String(min) : null, dir });
    }
  }
  return out;
}

// Reasons the source can't run on the target Foundry (empty = compatible). A world
// migrates up into a build but never down — not even a patch — and a different
// major needs its own instance.
export function reconcileIssues(worlds: { id: string; coreVersion?: string }[], packages: EnvPackage[], target: string): string[] {
  const issues: string[] = [];
  const tMajor = majorOf(target);
  for (const w of worlds) {
    if (!w.coreVersion) continue;
    if (majorOf(w.coreVersion) !== tMajor) issues.push(`world '${w.id}' is Foundry ${majorOf(w.coreVersion)}; the target is ${tMajor} — deploy a separate v${majorOf(w.coreVersion)} instance`);
    else if (cmpVersion(w.coreVersion, target) > 0) issues.push(`world '${w.id}' was saved on Foundry ${w.coreVersion}; the target build is ${target} — cannot downgrade (use a >= ${w.coreVersion} image)`);
  }
  for (const p of packages) {
    if (p.minimum && cmpVersion(p.minimum, target) > 0) issues.push(`${p.kind} '${p.id}' requires Foundry >= ${p.minimum}; the target build is ${target}`);
  }
  return issues;
}

async function reconcileEnvironment(worldDirs: string[], packages: EnvPackage[], target: string): Promise<void> {
  const worlds = await Promise.all(worldDirs.map(async wdir => {
    const wj = await readFile(join(wdir, 'world.json'), 'utf8').then(JSON.parse).catch(() => ({})) as { id?: string; coreVersion?: string };
    return { id: wj.id ?? basename(wdir), coreVersion: wj.coreVersion };
  }));
  const issues = reconcileIssues(worlds, packages, target);
  if (issues.length) throw new EnvironmentConflict(`import source is incompatible with the target Foundry (${target}):\n  - ${issues.join('\n  - ')}`);
}

// Copy a system/module into place; on an id clash keep the higher version.
async function copyPackage(p: EnvPackage): Promise<'copied' | 'upgraded' | 'skipped'> {
  const destBase = join(DATA_DIR, 'Data', p.kind === 'system' ? 'systems' : 'modules');
  const dest = join(destBase, p.id);
  const existed = await pathExists(dest);
  if (existed) {
    const cur = await readFile(join(dest, `${p.kind}.json`), 'utf8').then(JSON.parse).then((j: { version?: unknown }) => String(j.version ?? '0')).catch(() => '0');
    if (cmpVersion(p.version, cur) <= 0) return 'skipped';
  }
  // .partial + rename as in placeWorld, so an interrupted copy is retried, not
  // mistaken for an installed package.
  await mkdir(destBase, { recursive: true });
  const partial = `${dest}.partial`;
  await rm(partial, { recursive: true, force: true }).catch(() => undefined);
  await cp(p.dir, partial, { recursive: true });
  if (existed) await rm(dest, { recursive: true, force: true });
  await rename(partial, dest);
  return existed ? 'upgraded' : 'copied';
}

const PACKAGE_DIRS = new Set(['worlds', 'systems', 'modules']);

// Worlds reference paths outside worlds/ — uploads, asset libraries — so the rest
// of Data/ comes along too. Merged per file so a second source's files land beside
// the first's; existing files are never overwritten, and each lands via .partial +
// rename so an interrupted boot can't leave a truncated file.
async function copyExtras(dataRoot: string): Promise<void> {
  let copied = 0;
  const copyFile = async (src: string, dest: string) => {
    if (await pathExists(dest)) return;
    await cp(src, `${dest}.partial`);
    await rename(`${dest}.partial`, dest);
    copied++;
  };
  const walk = async (src: string, dest: string) => {
    await mkdir(dest, { recursive: true });
    for (const e of await readdir(src, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(join(src, e.name), join(dest, e.name));
      else if (e.isFile() || e.isSymbolicLink()) await copyFile(join(src, e.name), join(dest, e.name));
    }
  };
  const destRoot = join(DATA_DIR, 'Data');
  await mkdir(destRoot, { recursive: true });
  for (const e of await readdir(dataRoot, { withFileTypes: true })) {
    if (PACKAGE_DIRS.has(e.name)) continue;
    if (e.isDirectory()) await walk(join(dataRoot, e.name), join(destRoot, e.name));
    else if (e.isFile() || e.isSymbolicLink()) await copyFile(join(dataRoot, e.name), join(destRoot, e.name));
  }
  if (copied) console.log(`[quicksilver] copied ${copied} extra Data files`);
}

async function importOneSource(src: string, isZip: boolean, name: string, localize: boolean, target: string): Promise<ImportResult> {
  // Zips stage under DATA_DIR so the world can be renamed into place (same
  // filesystem); a directory is copied, leaving the mount untouched.
  let root = src, viaRename = false, staged: string | null = null;
  if (isZip) {
    staged = join(STAGING_DIR, name);
    await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    await extractZip(src, staged);
    root = staged;
    viaRename = true;
  }
  const out: ImportResult = { worlds: [], skipped: [] };
  try {
    const worldDirs = await findWorldDirs(root);
    // Reconcile before anything is placed, so an incompatible source fails the
    // boot instead of half-importing. A full install also brings its packages.
    const dataRoot = await findDataRoot(root);
    const packages = dataRoot ? await readPackages(dataRoot) : [];
    if (worldDirs.length || packages.length) await reconcileEnvironment(worldDirs, packages, target);
    for (const p of packages) {
      // A package that won't copy is no reason to lose the source's worlds.
      try {
        const action = await copyPackage(p);
        if (action !== 'skipped') console.log(`[quicksilver] ${action} ${p.kind} '${p.id}' v${p.version}`);
      } catch (err) {
        console.error(`[quicksilver] could not copy ${p.kind} '${p.id}': ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (dataRoot) {
      await copyExtras(dataRoot).catch(err =>
        console.error(`[quicksilver] could not copy extra Data entries: ${err instanceof Error ? err.message : String(err)}`));
    }
    if (!worldDirs.length && !dataRoot) console.log(`[quicksilver] no world found in import source '${name}', skipping`);
    for (const wdir of worldDirs) {
      const { world, placed } = await placeWorld(wdir, name, viaRename);
      if (!placed) { out.skipped.push(world.id); continue; }
      out.worlds.push(world);
      if (localize) await localizeWorld(world.id);
    }
  } finally {
    if (staged) await rm(staged, { recursive: true, force: true }).catch(() => undefined);
  }
  return out;
}

export async function importSources(target: string): Promise<ImportResult> {
  const result: ImportResult = { worlds: [], skipped: [] };
  const entries = await readdir(IMPORT_DIR, { withFileTypes: true }).catch(() => []);

  const localize = !await keepRemoteAssets();
  const state = await loadState();
  for (const entry of entries) {
    const src = join(IMPORT_DIR, entry.name);
    const isZip = entry.isFile() && entry.name.toLowerCase().endsWith('.zip');
    if (!isZip && !entry.isDirectory()) continue;

    const fp = await fingerprint(src).catch(() => null);
    if (!fp || state.sources[fp]) continue;

    // Record every source once handled — placed, skipped, or failed — so a mount
    // left in place isn't re-scanned each boot, and one bad source never aborts
    // the rest of provisioning. An incompatible source is the exception: it
    // rethrows so the boot fails with the reason.
    let placedIds: string[] = [];
    try {
      const one = await importOneSource(src, isZip, entry.name, localize, target);
      result.worlds.push(...one.worlds);
      result.skipped.push(...one.skipped);
      placedIds = one.worlds.map(w => w.id);
    } catch (err) {
      if (err instanceof EnvironmentConflict) throw err;
      console.error(`[quicksilver] import of '${entry.name}' failed, skipping: ${err instanceof Error ? err.message : String(err)}`);
    }
    state.sources[fp] = { at: new Date().toISOString(), worlds: placedIds };
    // Saved per source, so a fatal conflict in a later one can't forget this one.
    await saveState(state);
  }

  await stampWorlds(target);
  return result;
}
