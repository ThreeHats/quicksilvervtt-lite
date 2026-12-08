// Imports worlds, packages and data from the read-only mounts under /import, thus a
// user can move an existing Foundry setup in with no manual steps.

import { ClassicLevel } from 'classic-level';
import { mkdir, rm, rename, cp, readdir, readFile, writeFile, stat, realpath } from 'fs/promises';
import type { Dirent } from 'fs';
import { join, basename, dirname, sep } from 'path';
import { DATA_DIR, pathExists, writeFileAtomic, extractZip } from './common';
import { isSlug } from './schema';
import { cmpVersion, majorOf } from './versions';

const IMPORT_DIR = process.env.QUICKSILVER_IMPORT ?? '/import';
const WORLDS_DIR = join(DATA_DIR, 'Data', 'worlds');
const STATE_PATH = join(DATA_DIR, '.quicksilver-import-state.json');
const STAGING_DIR = join(DATA_DIR, '.import-staging');

interface WorldJson { id?: string; title?: string; system?: string }
export interface ImportedWorld { id: string; title: string; system: string; source: string }
export interface ImportResult { worlds: ImportedWorld[]; skipped: string[]; failed: { source: string; error: string }[] }

// `retry` marks a source that did not import fully: the next boot imports it
// again.
interface ImportState { sources: Record<string, { at: string; worlds: string[]; retry?: boolean }> }

async function loadState(): Promise<ImportState> {
  try { return JSON.parse(await readFile(STATE_PATH, 'utf8')) as ImportState; }
  catch { return { sources: {} }; }
}

async function saveState(state: ImportState): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFileAtomic(STATE_PATH, JSON.stringify(state, null, 2));
}

// Written into a world before it moves into place, and removed when the state
// is saved. It holds the source fingerprint, thus a boot interrupted between the
// two still knows that this import placed the world.
const PLACED_MARKER = '.quicksilver-import';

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

// A world.json id that is not a slug is replaced with the id from the
// directory name, so the id that a later boot reads matches the directory.
async function writeWorldId(worldDir: string, id: string): Promise<void> {
  const path = join(worldDir, 'world.json');
  const wj = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  wj.id = id;
  await writeFileAtomic(path, JSON.stringify(wj, null, 2));
}

// The directory name as a world id: a trailing `.zip` removed (a zip with
// world.json at its root stages under the zip name), and each character that
// the slug rule refuses replaced with '-'.
function dirNameId(dir: string): string {
  return basename(dir).replace(/\.zip$/i, '').replace(/[^A-Za-z0-9_.-]/g, '-');
}

// What the import does with one world dir of a source: `place` it, `resume` a
// placement that this source started on an interrupted boot, or `skip` it.
interface WorldPlan { dir: string; world: ImportedWorld; idInJson?: string; coreVersion?: string; action: 'place' | 'resume' | 'skip' }

async function planWorld(srcDir: string, source: string, fp: string): Promise<WorldPlan> {
  const wj = JSON.parse(await readFile(join(srcDir, 'world.json'), 'utf8')) as WorldJson & { coreVersion?: string };
  const id = isSlug(wj.id) ? wj.id : dirNameId(srcDir);
  const plan: WorldPlan = { dir: srcDir, world: { id, title: wj.title ?? id, system: wj.system ?? '', source }, idInJson: wj.id, coreVersion: wj.coreVersion, action: 'place' };
  if (!isSlug(id)) {
    console.warn(`[quicksilver] world at '${basename(srcDir)}' has no usable id, skipping`);
    plan.action = 'skip';
  } else if ((await readdir(join(WORLDS_DIR, id)).catch(() => [] as string[])).length) {
    const marker = await readFile(join(WORLDS_DIR, id, PLACED_MARKER), 'utf8').catch(() => null);
    plan.action = marker === fp ? 'resume' : 'skip';
    if (plan.action === 'skip') console.log(`[quicksilver] world '${id}' already present — not overwriting`);
  }
  return plan;
}

async function placeWorld(plan: WorldPlan, fp: string, viaRename: boolean, roots: string[]): Promise<void> {
  const { id } = plan.world;
  const dest = join(WORLDS_DIR, id);
  if (plan.action === 'place') {
    await mkdir(WORLDS_DIR, { recursive: true });
    if (viaRename) {
      await writeFile(join(plan.dir, PLACED_MARKER), fp);
      await rename(plan.dir, dest);
    } else {
      // Copy through a sibling .partial then rename, so an interrupted copy can't
      // leave a half-written world the next run treats as already present.
      const partial = `${dest}.partial`;
      await rm(partial, { recursive: true, force: true }).catch(() => undefined);
      await copyTree(plan.dir, partial, roots);
      await writeFile(join(partial, PLACED_MARKER), fp);
      await rename(partial, dest);
    }
  }
  if (plan.idInJson !== id) await writeWorldId(dest, id);
  console.log(`[quicksilver] imported world '${id}'`);
}

export interface StampResult { stamped: string[]; blocked: { id: string; migration: string }[]; unchecked: string[] }

// Foundry does not auto-launch a world whose recorded build is older than the running
// build. Same major only, never down: real migrations stay with Foundry. A world
// that would skip a core migration keeps its version (`blocked`). With no
// migration table (`keys` null), no world is stamped (`unchecked`).
export async function stampWorlds(target: string, ids: ReadonlySet<string>, keys: string[] | null): Promise<StampResult> {
  const r: StampResult = { stamped: [], blocked: [], unchecked: [] };
  for (const e of await readdir(WORLDS_DIR, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory() || !ids.has(e.name)) continue;
    const dir = join(WORLDS_DIR, e.name);
    const wj = await readFile(join(dir, 'world.json'), 'utf8').then(JSON.parse).catch(() => null) as Record<string, unknown> | null;
    const core = typeof wj?.coreVersion === 'string' ? wj.coreVersion : null;
    if (!wj || !core || majorOf(core) !== majorOf(target) || cmpVersion(target, core) <= 0) continue;
    if (!keys) { r.unchecked.push(e.name); continue; }
    const migration = skippedMigration(keys, core, target);
    if (migration) r.blocked.push({ id: e.name, migration });
    else { await stampWorldCoreVersion(dir, wj, core, target); r.stamped.push(e.name); }
  }
  return r;
}

// Keys of the core migration table in Foundry's dist/migrations.mjs. The keys
// come from the text, because an import of the file needs Foundry modules and
// globals. A key is quoted ("0.7.3") or a bare number (9.224, 12). Null when
// the file is missing or its `export default{…}` does not parse. Checked
// against the file of Foundry 14.371.
export async function coreMigrationKeys(appDir: string): Promise<string[] | null> {
  const text = await readFile(join(appDir, 'dist', 'migrations.mjs'), 'utf8').catch(() => null);
  const body = text?.match(/export\s+default\s*\{([^{}]*)\}/)?.[1];
  if (body === undefined) return null;
  const keys = [...body.matchAll(/(?:^|,)\s*(?:"([^"]+)"|'([^']+)'|(\d+(?:\.\d+)*))\s*:/g)].map(m => m[1] ?? m[2] ?? m[3]);
  return keys.length ? keys : null;
}

// The first core migration key K with from < K <= to. World#migrateCore runs
// only the keys newer than the coreVersion of the world, thus a stamp from
// `from` to `to` makes Foundry skip K.
export function skippedMigration(keys: string[], from: string, to: string): string | null {
  return keys.find(k => cmpVersion(k, from) > 0 && cmpVersion(k, to) <= 0) ?? null;
}

async function stampWorldCoreVersion(worldDir: string, wj: Record<string, unknown>, core: string, target: string): Promise<void> {
  wj.coreVersion = target;
  const compat = wj.compatibility && typeof wj.compatibility === 'object' && !Array.isArray(wj.compatibility)
    ? wj.compatibility as Record<string, unknown> : {};
  compat.verified = target;
  wj.compatibility = compat;
  await writeFileAtomic(join(worldDir, 'world.json'), JSON.stringify(wj, null, 2));
  console.log(`[quicksilver] stamped world '${typeof wj.id === 'string' ? wj.id : basename(worldDir)}' to Foundry ${target} (was ${core})`);
}

// Ids of the worlds that an import placed, from every recorded source. A source
// entry with no `worlds` array counts as empty, so a hand-edited state file
// cannot stop the boot.
export async function importedWorldIds(): Promise<Set<string>> {
  const ids = new Set<string>();
  const state = await loadState() as Partial<ImportState> | null;
  for (const src of Object.values(state?.sources ?? {})) {
    const worlds: unknown = src?.worlds;
    if (!Array.isArray(worlds)) continue;
    for (const id of worlds) if (typeof id === 'string') ids.add(id);
  }
  return ids;
}

// Worlds already in the data dir, for provisioning without a config file. The
// directory name is the id, because that is the path that Foundry and setup use.
// The .partial and .old dirs of an interrupted copy are not worlds.
export async function listWorlds(): Promise<Pick<ImportedWorld, 'id' | 'title' | 'system'>[]> {
  const out: Pick<ImportedWorld, 'id' | 'title' | 'system'>[] = [];
  for (const e of await readdir(WORLDS_DIR, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory() || !isSlug(e.name) || /\.(partial|old)$/.test(e.name)) continue;
    const wj = await readFile(join(WORLDS_DIR, e.name, 'world.json'), 'utf8').then(JSON.parse).catch(() => null) as WorldJson | null;
    if (wj && typeof wj === 'object') out.push({ id: e.name, title: wj.title ?? e.name, system: wj.system ?? '' });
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

export interface ImportConfig { import?: { rewriteForgeAssets?: boolean } }

// Forge asset localization is on by default; opt out to keep the remote URLs.
function keepRemoteAssets(cfg: ImportConfig | null): boolean {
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

async function reconcileEnvironment(worlds: WorldPlan[], packages: EnvPackage[], target: string): Promise<void> {
  const issues = reconcileIssues(worlds.map(w => ({ id: w.world.id, coreVersion: w.coreVersion })), packages, target);
  if (issues.length) throw new EnvironmentConflict(`import source is incompatible with the target Foundry (${target}):\n  - ${issues.join('\n  - ')}`);
}

// Copy a system/module into place; on an id clash keep the higher version.
// A link inside the package may point into the package or into the source.
async function copyPackage(p: EnvPackage, sourceReal: string): Promise<'copied' | 'upgraded' | 'skipped'> {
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
  const old = `${dest}.old`;
  await rm(partial, { recursive: true, force: true }).catch(() => undefined);
  await rm(old, { recursive: true, force: true }).catch(() => undefined);
  await copyTree(p.dir, partial, [sourceReal, await realpath(p.dir)]);
  // Swap through .old, because a rename that fails after a delete destroys the
  // installed package, and the saved source fingerprint stops the next boot
  // retrying. rename onto a non-empty dir fails, so dest must move away first.
  if (existed) await rename(dest, old);
  await rename(partial, dest);
  if (existed) await rm(old, { recursive: true, force: true }).catch(() => undefined);
  return existed ? 'upgraded' : 'copied';
}

const PACKAGE_DIRS = new Set(['worlds', 'systems', 'modules']);

// The real path of the file that `link` points to. Null when the target is
// missing, is not a regular file, or is outside each of `roots` (real paths).
async function linkedFileInside(link: string, roots: string[]): Promise<string | null> {
  const real = await realpath(link).catch(() => null);
  if (!real || !roots.some(r => real === r || real.startsWith(r + sep))) return null;
  return (await stat(real).catch(() => null))?.isFile() ? real : null;
}

// Copy the tree at `src` into `dest`. A file already at dest is kept. Foundry
// serves all of Data/ over HTTP, thus a symlink is copied as a file only when
// its target is a file inside one of `roots`. Other links are skipped. `skip`
// filters the top-level entries. Returns the count of copied files.
async function copyTree(src: string, dest: string, roots: string[], skip?: (name: string) => boolean): Promise<number> {
  let copied = 0;
  const copyFile = async (from: string, to: string, e: Dirent) => {
    if (await pathExists(to)) return;
    if (e.isSymbolicLink()) {
      const target = await linkedFileInside(from, roots);
      if (!target) {
        console.warn(`[quicksilver] skipped symlink '${from}': its target is not a file inside the import source`);
        return;
      }
      from = target;
    }
    await cp(from, `${to}.partial`, { dereference: true });
    await rename(`${to}.partial`, to);
    copied++;
  };
  const walk = async (from: string, to: string, top: boolean) => {
    await mkdir(to, { recursive: true });
    for (const e of await readdir(from, { withFileTypes: true })) {
      if (top && skip?.(e.name)) continue;
      if (e.isDirectory()) await walk(join(from, e.name), join(to, e.name), false);
      else if (e.isFile() || e.isSymbolicLink()) await copyFile(join(from, e.name), join(to, e.name), e);
    }
  };
  await walk(src, dest, true);
  return copied;
}

// Worlds use paths outside worlds/, such as uploads.
async function copyExtras(dataRoot: string, sourceReal: string): Promise<void> {
  const copied = await copyTree(dataRoot, join(DATA_DIR, 'Data'), [sourceReal], name => PACKAGE_DIRS.has(name));
  if (copied) console.log(`[quicksilver] copied ${copied} extra Data files`);
}

// `errors` collects what did not import. The source then runs again on the next boot.
interface SourceImport { worlds: ImportedWorld[]; skipped: string[]; errors: string[] }

const message = (err: unknown) => err instanceof Error ? err.message : String(err);

// Fills `out` as it goes, so the caller keeps the worlds placed before a throw.
async function importOneSource(src: string, isZip: boolean, name: string, fp: string, localize: boolean, target: string, out: SourceImport): Promise<void> {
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
  try {
    const rootReal = await realpath(root);
    const plans: WorldPlan[] = [];
    for (const wdir of await findWorldDirs(root)) {
      // A world with a bad world.json is no reason to lose the other worlds.
      try { plans.push(await planWorld(wdir, name, fp)); }
      catch (err) { out.errors.push(`world '${basename(wdir)}': ${message(err)}`); }
    }
    const toPlace = plans.filter(w => w.action !== 'skip');
    // Check before anything is placed, thus an incompatible source fails the boot
    // and does not import half of its content. A world already on disk is not
    // placed, thus it is not checked.
    const dataRoot = await findDataRoot(root);
    const packages = dataRoot ? await readPackages(dataRoot) : [];
    if (toPlace.length || packages.length) await reconcileEnvironment(toPlace, packages, target);
    for (const p of packages) {
      // A package that won't copy is no reason to lose the source's worlds.
      try {
        const action = await copyPackage(p, rootReal);
        if (action !== 'skipped') console.log(`[quicksilver] ${action} ${p.kind} '${p.id}' v${p.version}`);
      } catch (err) {
        out.errors.push(`${p.kind} '${p.id}': ${message(err)}`);
      }
    }
    if (dataRoot) {
      await copyExtras(dataRoot, rootReal).catch(err => { out.errors.push(`extra Data entries: ${message(err)}`); });
    }
    if (!plans.length && !out.errors.length && !dataRoot) console.log(`[quicksilver] no world found in import source '${name}', skipping`);
    for (const plan of plans) {
      if (plan.action === 'skip') { out.skipped.push(plan.world.id); continue; }
      await placeWorld(plan, fp, viaRename, [rootReal]);
      out.worlds.push(plan.world);
      // Localization is idempotent: a resumed world fetches only the refs that
      // are still remote.
      if (localize) await localizeWorld(plan.world.id);
    }
  } finally {
    if (staged) await rm(staged, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function importSources(target: string, cfg: ImportConfig | null = null): Promise<ImportResult> {
  const result: ImportResult = { worlds: [], skipped: [], failed: [] };
  const entries = await readdir(IMPORT_DIR, { withFileTypes: true }).catch(() => []);

  const localize = !keepRemoteAssets(cfg);
  const state = await loadState();
  for (const entry of entries) {
    const src = join(IMPORT_DIR, entry.name);
    const isZip = entry.isFile() && entry.name.toLowerCase().endsWith('.zip');
    if (!isZip && !entry.isDirectory()) continue;

    const fp = await fingerprint(src).catch(() => null);
    const prev = fp ? state.sources[fp] : undefined;
    if (!fp || (prev && !prev.retry)) continue;

    // A failed source is recorded with `retry`, thus one bad source does not stop
    // the boot and the next boot tries it again. A retry skips worlds already on
    // disk, thus the entry keeps the earlier ids.
    const one: SourceImport = { worlds: [], skipped: [], errors: [] };
    try {
      await importOneSource(src, isZip, entry.name, fp, localize, target, one);
    } catch (err) {
      if (err instanceof EnvironmentConflict) throw err;
      one.errors.push(message(err));
    }
    result.worlds.push(...one.worlds);
    result.skipped.push(...one.skipped);
    const placedIds = [...new Set([...(Array.isArray(prev?.worlds) ? prev.worlds : []), ...one.worlds.map(w => w.id)])];
    state.sources[fp] = { at: new Date().toISOString(), worlds: placedIds };
    if (one.errors.length) {
      state.sources[fp].retry = true;
      result.failed.push({ source: entry.name, error: one.errors.join('; ') });
      console.error(`[quicksilver] import of '${entry.name}' failed, the next boot tries again: ${one.errors.join('; ')}`);
    }
    // Saved per source, so a fatal conflict in a later one can't forget this one.
    await saveState(state);
    for (const w of one.worlds) await rm(join(WORLDS_DIR, w.id, PLACED_MARKER), { force: true });
  }

  return result;
}
