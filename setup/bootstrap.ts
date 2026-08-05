// Import an existing Foundry setup so a user can switch to quicksilvervtt-lite
// with no manual steps. Sources are mounted read-only at /import (a zip, e.g. a
// The Forge world export, or a directory). Each world lands in Data/worlds/<id>
// before provisioning, so the normal "world exists -> converge" path layers the
// config on top. Runs once per source (fingerprinted); never overwrites a world.

import { ClassicLevel } from 'classic-level';
import { mkdir, rm, rename, cp, readdir, readFile, writeFile, stat } from 'fs/promises';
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

async function placeWorld(srcDir: string, viaRename: boolean): Promise<{ world: ImportedWorld; placed: boolean }> {
  const wj = JSON.parse(await readFile(join(srcDir, 'world.json'), 'utf8')) as WorldJson;
  const id = typeof wj.id === 'string' && /^[A-Za-z0-9_.-]+$/.test(wj.id) ? wj.id : basename(srcDir);
  const world: ImportedWorld = { id, title: wj.title ?? id, system: wj.system ?? '', source: '' };
  const dest = join(WORLDS_DIR, id);
  if (await pathExists(dest) && (await readdir(dest).catch(() => [] as string[])).length) {
    console.log(`[quicksilver] world '${id}' already present — not overwriting`);
    return { world, placed: false };
  }
  await mkdir(WORLDS_DIR, { recursive: true });
  if (viaRename) await rename(srcDir, dest);
  else await cp(srcDir, dest, { recursive: true });
  console.log(`[quicksilver] imported world '${id}'`);
  return { world, placed: true };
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

export async function importSources(): Promise<ImportResult> {
  const result: ImportResult = { worlds: [], skipped: [] };
  const entries = await readdir(IMPORT_DIR, { withFileTypes: true }).catch(() => []);
  if (!entries.length) return result;

  const localize = !await keepRemoteAssets();
  const state = await loadState();
  for (const entry of entries) {
    const src = join(IMPORT_DIR, entry.name);
    const isZip = entry.isFile() && entry.name.toLowerCase().endsWith('.zip');
    if (!isZip && !entry.isDirectory()) continue;

    const fp = await fingerprint(src).catch(() => null);
    if (!fp || state.sources[fp]) continue;

    // Zips stage under DATA_DIR so the world can be renamed into place (same
    // filesystem); a directory source is copied, leaving the mount untouched.
    let root = src, viaRename = false, staged: string | null = null;
    if (isZip) {
      staged = join(STAGING_DIR, entry.name);
      await rm(staged, { recursive: true, force: true }).catch(() => undefined);
      await extractZip(src, staged);
      root = staged;
      viaRename = true;
    }

    try {
      const worldDirs = await findWorldDirs(root);
      if (!worldDirs.length) {
        console.log(`[quicksilver] no world found in import source '${entry.name}', skipping`);
        continue;
      }
      const placedIds: string[] = [];
      for (const wdir of worldDirs) {
        const { world, placed } = await placeWorld(wdir, viaRename);
        if (placed) {
          result.worlds.push({ ...world, source: entry.name });
          placedIds.push(world.id);
          if (localize) {
            const r = await rewriteForgeAssets(join(WORLDS_DIR, world.id), world.id);
            if (r.assets || r.failed) {
              console.log(`[quicksilver] localized ${r.assets} Forge asset(s) in ${r.docs} doc(s)${r.failed ? `; ${r.failed} unreachable, left remote` : ''}`);
            }
          }
        } else {
          result.skipped.push(world.id);
        }
      }
      state.sources[fp] = { at: new Date().toISOString(), worlds: placedIds };
    } finally {
      if (staged) await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  await saveState(state);
  return result;
}
