// Quicksilver VTT Lite — host-side world backups + asset bloat tracking.
//
// qsl-lite owns /data, so it can do what a Foundry module never can from
// inside a live world: tar the real world databases and measure on-disk asset
// sizes. Both jobs are scheduled here (a background loop in the maintenance
// patch calls `--once` on a timer) and their results are written to a
// FilePicker-visible status file under Data/ that the foundry-server-to-server
// module reads to surface backup/bloat state in-world. See README ("World
// backups and asset bloat tracking") for the config keys and the status-file
// contract.
//
// Modes:
//   --enabled   exit 0 if backups or bloat tracking are enabled, else 1
//   --interval  print the scheduler wake interval in seconds
//   --once      run whichever jobs are due (schedule checked against state)
//   --force     run every enabled job now, ignoring the schedule (tests/manual)

import { spawn } from 'child_process';
import { createReadStream, createWriteStream } from 'fs';
import yazl from 'yazl';
import { mkdir, readdir, stat, readFile, writeFile, rm, rename, cp, statfs } from 'fs/promises';
import { join, sep } from 'path';
import { createHash } from 'crypto';
import { DATA_DIR, pathExists, readConfigFile } from './common';

interface BackupConfig {
  enabled?: boolean;
  hour?: number;             // local hour 0-23 to run the daily job
  intervalDays?: number;     // run every N days (default 1)
  retention?: number;        // snapshots kept per world (slot ring, default 7)
  worlds?: string[];         // world ids, or ["*"]/omitted for all worlds
  outputDir?: string;        // where snapshots land (mount a host volume here)
  includeFullData?: boolean; // also back up all of Data/ (heavy; default off)
  mode?: 'archive' | 'mirror'; // archive = tar file (default); mirror = rsync snapshot tree
  compression?: 'gzip' | 'zstd' | 'none'; // archive mode only
  webhookUrl?: string;
  webhookUrlFile?: string;   // read the webhook URL from a file (docker secret)
}

interface BloatConfig {
  enabled?: boolean;
  hour?: number;
  intervalDays?: number;
  historyLength?: number;    // samples kept in the status file (default 90)
  minFreePercent?: number;   // warn when the data volume's free space drops below this %
  minFreeBytes?: number;     // …or below this many bytes free
  duplicateScan?: boolean;   // scan for byte-identical uploaded files (default on)
  duplicateMinBytes?: number; // ignore files smaller than this in the scan (default 64 KiB)
  scanDirs?: string[];       // override the dirs scanned for duplicates
  webhookUrl?: string;
  webhookUrlFile?: string;
}

interface Config {
  backups?: BackupConfig;
  bloatTracking?: BloatConfig;
  export?: { outputDir?: string };
}

// Foundry serves everything under Data/ over HTTP, so the status file the
// module fetches lives there; the scheduling state (last-run timestamps) is a
// dotfile at the data root, out of Foundry's reach, like the setup-result file.
const FOUNDRY_DATA = join(DATA_DIR, 'Data');
const WORLDS_DIR = join(FOUNDRY_DATA, 'worlds');
const STATUS_PATH = join(FOUNDRY_DATA, 'quicksilver', 'status.json');
const STATE_PATH = join(DATA_DIR, '.quicksilver-maintenance-state.json');
const DEFAULT_BACKUP_DIR = join(DATA_DIR, 'quicksilver-backups');
const CONTRACT_VERSION = 1;
const CHECK_INTERVAL_SECONDS = Number(process.env.QUICKSILVER_MAINTENANCE_INTERVAL) || 600;
const DAY_MS = 24 * 60 * 60 * 1000;
// Default local run hours when the config doesn't set one.
const BACKUP_HOUR = 4;
const BLOAT_HOUR = 5;

const log = (msg: string) => console.log(`[quicksilver] ${msg}`);

async function loadConfig(): Promise<Config> {
  return ((await readConfigFile()) ?? {}) as Config;
}

// A job is due once the local clock passes the configured hour on the day it
// next comes around (intervalDays after the last run). A never-run job is
// treated as if it last ran a full interval ago, so it fires at the next
// scheduled hour if the container starts before that hour, otherwise on the
// first cycle after boot.
function isDue(lastRunAt: number, hour: number, intervalDays: number, now: number): boolean {
  const anchor = lastRunAt > 0 ? lastRunAt : now - intervalDays * DAY_MS;
  const d = new Date(anchor);
  const due = new Date(d.getFullYear(), d.getMonth(), d.getDate() + intervalDays, hour, 0, 0, 0);
  return now >= due.getTime();
}

interface MaintenanceState {
  version: number;
  backups: { lastRunAt: number };
  bloat: { lastRunAt: number };
}

async function loadState(): Promise<MaintenanceState> {
  try {
    const s = JSON.parse(await readFile(STATE_PATH, 'utf8'));
    if (s && typeof s === 'object') {
      return {
        version: 1,
        backups: { lastRunAt: Number(s.backups?.lastRunAt) || 0 },
        bloat: { lastRunAt: Number(s.bloat?.lastRunAt) || 0 },
      };
    }
  } catch { /* absent or malformed — start fresh */ }
  return { version: 1, backups: { lastRunAt: 0 }, bloat: { lastRunAt: 0 } };
}

async function saveState(state: MaintenanceState): Promise<void> {
  const tmp = `${STATE_PATH}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2));
  await rename(tmp, STATE_PATH);
}

interface StatusFile {
  version: number;
  generator: string;
  generatedAt: string;
  backups: BackupStatus | null;
  bloat: BloatStatus | null;
}

interface ArchiveRun {
  world: string;
  file: string;
  sizeBytes: number;
  status: 'ok' | 'failed';
  warning: string | null;
}

interface BackupStatus {
  enabled: boolean;
  schedule: { hour: number; intervalDays: number };
  mode: 'archive' | 'mirror';
  retention: number;
  outputDir: string;
  worlds: string[];
  webhookConfigured: boolean;
  lastRun: {
    startedAt: string;
    finishedAt: string;
    status: 'ok' | 'partial' | 'failed';
    error: string | null;
    archives: ArchiveRun[];
  } | null;
  archives: { world: string; file: string; sizeBytes: number; createdAt: string }[];
  history: { startedAt: string; status: string; totalBytes: number; archiveCount: number }[];
}

interface DiskUsage {
  path: string;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  usedPercent: number;
}

interface DuplicateReport {
  scanned: boolean;
  groups: number;
  wastedBytes: number;
  top: { hash: string; sizeBytes: number; count: number; paths: string[] }[];
}

interface BloatStatus {
  enabled: boolean;
  schedule: { hour: number; intervalDays: number };
  dataDir: string;
  lastScanAt: string | null;
  totalBytes: number;
  directories: { path: string; bytes: number; deltaBytes: number }[];
  worlds: { id: string; bytes: number; deltaBytes: number }[];
  disk: DiskUsage | null;
  lowSpace: boolean;
  duplicates: DuplicateReport | null;
  webhookConfigured: boolean;
  history: { scanAt: string; totalBytes: number; directories: Record<string, number> }[];
}

async function loadStatus(): Promise<StatusFile | null> {
  try {
    return JSON.parse(await readFile(STATUS_PATH, 'utf8')) as StatusFile;
  } catch {
    return null;
  }
}

async function writeStatus(status: StatusFile): Promise<void> {
  status.generatedAt = new Date().toISOString();
  await mkdir(join(FOUNDRY_DATA, 'quicksilver'), { recursive: true });
  const tmp = `${STATUS_PATH}.tmp`;
  await writeFile(tmp, JSON.stringify(status, null, 2));
  await rename(tmp, STATUS_PATH);
}

const WEBHOOK_URL_RE = /^https:\/\/((ptb|canary)\.)?discord(app)?\.com\/api\/webhooks\//;

async function resolveWebhookUrl(cfg: BackupConfig | BloatConfig): Promise<string> {
  if (cfg.webhookUrlFile) {
    try { return (await readFile(cfg.webhookUrlFile, 'utf8')).trim(); } catch { return ''; }
  }
  return (cfg.webhookUrl ?? '').trim();
}

// Never logs the URL itself — only whether a post was attempted and its result.
async function postDiscord(url: string, payload: unknown): Promise<void> {
  if (!url) return;
  if (!WEBHOOK_URL_RE.test(url)) {
    log('Discord webhook URL is not a discord.com/api/webhooks URL — not sending');
    return;
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) log(`Discord webhook rejected the notification (HTTP ${res.status})`);
  } catch (err) {
    log(`Discord webhook post failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function deltaMb(bytes: number): string {
  return `${bytes >= 0 ? '+' : '-'}${(Math.abs(bytes) / (1024 * 1024)).toFixed(2)} MB`;
}

function run(cmd: string, args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'inherit'] });
    child.on('error', reject);
    child.on('close', code => resolve(code ?? 0));
  });
}

function hasBinary(name: string): Promise<boolean> {
  return run('sh', ['-c', `command -v ${name} >/dev/null 2>&1`]).then(c => c === 0).catch(() => false);
}

// Only GNU tar gives exit 1 the benign "files changed" meaning; busybox tar
// (Alpine v11/v12) reuses it for real errors. Probed once, fail-closed.
let gnuTarProbe: Promise<boolean> | undefined;
function isGnuTar(): Promise<boolean> {
  return gnuTarProbe ??= new Promise(resolve => {
    const child = spawn('tar', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('error', () => resolve(false));
    child.on('close', () => resolve(/GNU tar/.test(out)));
  });
}

// tar piped into zstd, spawned without a shell (world ids/paths are never
// shell-parsed) and with BOTH exit codes observed — a `sh -c` pipeline reports
// only zstd's, recording a truncated archive as ok when tar fails. Returns
// tar's exit code (so 1 keeps its live-world-warning meaning), folded to >=2
// when zstd fails. `-T0` lets zstd use every core.
function runTarZstd(parent: string, name: string, tmp: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const tar = spawn('tar', ['-cf', '-', '-C', parent, name], { stdio: ['ignore', 'pipe', 'inherit'] });
    const zstd = spawn('zstd', ['-q', '-T0', '-o', tmp], { stdio: ['pipe', 'ignore', 'inherit'] });
    tar.stdout.pipe(zstd.stdin);
    tar.on('error', reject);
    zstd.on('error', reject);
    let tarCode: number | null = null;
    let zstdCode: number | null = null;
    const finish = () => {
      if (tarCode === null || zstdCode === null) return;
      resolve(zstdCode !== 0 ? Math.max(zstdCode, 2) : tarCode);
    };
    tar.on('close', code => { tarCode = code ?? 0; finish(); });
    zstd.on('close', code => { zstdCode = code ?? 0; finish(); });
  });
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_');
}

// Archives one directory. On GNU tar exit 1 is "files changed while reading" — a
// live-world warning, not a failure (byte-consistent backups need the world
// stopped). Any exit >= 2, and any non-zero on busybox, is a real failure.
async function archiveDir(
  parent: string, name: string, destBase: string, compression: 'gzip' | 'zstd' | 'none',
): Promise<{ file: string; sizeBytes: number; warning: string | null }> {
  const useZstd = compression === 'zstd' && await hasBinary('zstd');
  if (compression === 'zstd' && !useZstd) log('zstd binary not found — falling back to gzip');
  const ext = useZstd ? 'tar.zst' : compression === 'none' ? 'tar' : 'tar.gz';
  const file = `${destBase}.${ext}`;
  const tmp = `${file}.tmp`;

  let code: number;
  if (useZstd) {
    code = await runTarZstd(parent, name, tmp);
  } else {
    const flags = compression === 'none' ? '-cf' : '-czf';
    code = await run('tar', [flags, tmp, '-C', parent, name]);
  }

  if (code >= 2 || (code === 1 && !await isGnuTar())) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw new Error(`tar exited ${code} archiving ${name}`);
  }
  await rm(file, { force: true }).catch(() => undefined);
  await rename(tmp, file);
  const size = (await stat(file)).size;
  return { file, sizeBytes: size, warning: code === 1 ? 'some files changed while archiving (live world)' : null };
}

// Mirror one directory into a fresh timestamped snapshot dir. rsync --link-dest
// hardlinks files unchanged since the previous snapshot, so every snapshot is a
// full browsable tree that only costs disk (and copy time) for what changed —
// the incremental dump the DB and a live world both benefit from. rsync exit 24
// ("some files vanished") is the mirror analogue of tar's exit 1: surfaced as a
// warning, not a failure. Falls back to a full copy when rsync isn't installed.
async function mirrorDir(
  parent: string, name: string, dest: string, linkDest: string | null,
): Promise<{ file: string; sizeBytes: number; warning: string | null }> {
  let warning: string | null = null;
  const partial = `${dest}.partial`;
  await rm(partial, { recursive: true, force: true }).catch(() => undefined);
  if (await hasBinary('rsync')) {
    const args = ['-a', '--delete'];
    if (linkDest) args.push(`--link-dest=${linkDest}`);
    args.push(`${join(parent, name)}/`, `${partial}/`);
    const code = await run('rsync', args);
    if (code === 24) warning = 'some files vanished while mirroring (live world)';
    else if (code !== 0) throw new Error(`rsync exited ${code} mirroring ${name}`);
  } else {
    log('rsync not found — falling back to a full copy (no incremental hardlinks)');
    await cp(join(parent, name), partial, { recursive: true });
  }
  await rename(partial, dest);
  return { file: dest, sizeBytes: await duBytes(dest), warning };
}

const ARCHIVE_RE = /\.tar(\.gz|\.zst)?$/;
const SNAPSHOT_RE = /\.\d{4}-\d{2}-\d{2}_[\d-]+Z$/; // <scope>.<stamp>, no extension

// Slot-ring retention: keep the newest N snapshots for each scope (a world id or
// "full-data"), deleting the rest. Real deletion is available host-side, so the
// ring is just "newest N by name" — timestamped names sort chronologically. The
// pattern keeps archive files and mirror dirs from rotating each other away when
// they share an outputDir.
async function rotate(outputDir: string, scope: string, keep: number, pattern = ARCHIVE_RE): Promise<string[]> {
  const entries = (await readdir(outputDir).catch(() => [] as string[]))
    .filter(f => f.startsWith(`${scope}.`) && pattern.test(f))
    .sort();
  const survivors = entries.slice(Math.max(0, entries.length - keep));
  for (const stale of entries.slice(0, Math.max(0, entries.length - keep))) {
    await rm(join(outputDir, stale), { recursive: true, force: true }).catch(() => undefined);
  }
  return survivors;
}

async function resolveBackupWorlds(cfg: BackupConfig): Promise<string[]> {
  const configured = (cfg.worlds ?? []).filter(w => w && w !== '*');
  if (configured.length > 0) return configured;
  const entries = await readdir(WORLDS_DIR, { withFileTypes: true }).catch(() => []);
  return entries.filter(e => e.isDirectory()).map(e => e.name);
}

// The most recent mirror snapshot for a scope, to hardlink the next one against.
async function latestSnapshot(outputDir: string, scope: string): Promise<string | null> {
  const dirs = (await readdir(outputDir).catch(() => [] as string[]))
    .filter(f => f.startsWith(`${scope}.`) && SNAPSHOT_RE.test(f))
    .sort();
  return dirs.length ? join(outputDir, dirs[dirs.length - 1]) : null;
}

async function runBackup(cfg: BackupConfig, status: StatusFile): Promise<void> {
  const startedAt = new Date();
  const retention = clampRetention(cfg.retention);
  const mode = cfg.mode === 'mirror' ? 'mirror' : 'archive';
  const compression = cfg.compression ?? 'gzip';
  const outputDir = cfg.outputDir ?? DEFAULT_BACKUP_DIR;
  const worlds = await resolveBackupWorlds(cfg);
  const webhookUrl = await resolveWebhookUrl(cfg);
  const ringPattern = mode === 'mirror' ? SNAPSHOT_RE : ARCHIVE_RE;

  log(`Running world backup (${mode}, ${worlds.length} world(s)) → ${outputDir}`);
  await mkdir(outputDir, { recursive: true });

  const runArchives: ArchiveRun[] = [];
  const at = stamp();
  const scopes: { scope: string; parent: string; name: string }[] =
    worlds.map(id => ({ scope: id, parent: WORLDS_DIR, name: id }));
  if (cfg.includeFullData) scopes.push({ scope: 'full-data', parent: DATA_DIR, name: 'Data' });

  for (const { scope, parent, name } of scopes) {
    if (!await pathExists(join(parent, name))) {
      log(`Skipping backup of '${scope}' — ${join(parent, name)} does not exist`);
      continue;
    }
    try {
      const dest = join(outputDir, `${scope}.${at}`);
      const { file, sizeBytes, warning } = mode === 'mirror'
        ? await mirrorDir(parent, name, dest, await latestSnapshot(outputDir, scope))
        : await archiveDir(parent, name, dest, compression);
      runArchives.push({ world: scope, file: file.split('/').pop()!, sizeBytes, status: 'ok', warning });
      log(`Backed up '${scope}' → ${file.split('/').pop()} (${mb(sizeBytes)})${warning ? ' [' + warning + ']' : ''}`);
    } catch (err) {
      runArchives.push({ world: scope, file: '', sizeBytes: 0, status: 'failed', warning: err instanceof Error ? err.message : String(err) });
      log(`Backup of '${scope}' FAILED: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const ringScopes = [...worlds, ...(cfg.includeFullData ? ['full-data'] : [])];
  const currentRing: BackupStatus['archives'] = [];
  for (const scope of ringScopes) {
    for (const file of await rotate(outputDir, scope, retention, ringPattern)) {
      const full = join(outputDir, file);
      const st = await stat(full).catch(() => null);
      if (!st) continue;
      const sizeBytes = mode === 'mirror' ? await duBytes(full) : st.size;
      currentRing.push({ world: scope, file, sizeBytes, createdAt: st.mtime.toISOString() });
    }
  }

  const failed = runArchives.filter(a => a.status === 'failed').length;
  const runStatus: 'ok' | 'partial' | 'failed' =
    failed === 0 ? 'ok' : failed === runArchives.length ? 'failed' : 'partial';
  const totalBytes = runArchives.reduce((n, a) => n + a.sizeBytes, 0);
  const finishedAt = new Date();

  const history = status.backups?.history ?? [];
  history.unshift({ startedAt: startedAt.toISOString(), status: runStatus, totalBytes, archiveCount: runArchives.length });

  status.backups = {
    enabled: true,
    schedule: { hour: clampHour(cfg.hour, BACKUP_HOUR), intervalDays: clampDays(cfg.intervalDays) },
    mode,
    retention,
    outputDir,
    worlds,
    webhookConfigured: !!webhookUrl,
    lastRun: {
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      status: runStatus,
      error: runStatus === 'ok' ? null : `${failed} archive(s) failed`,
      archives: runArchives,
    },
    archives: currentRing,
    history: history.slice(0, 30),
  };

  if (webhookUrl) {
    await postDiscord(webhookUrl, {
      username: 'Quicksilver Backups',
      embeds: [{
        title: `World backup — ${runStatus.toUpperCase()}`,
        description: `${mode} · ${runArchives.length} snapshot(s), ${mb(totalBytes)} total.`,
        color: runStatus === 'ok' ? 0x2ecc71 : runStatus === 'partial' ? 0xe67e22 : 0xe74c3c,
        fields: runArchives.map(a => ({
          name: a.world,
          value: a.status === 'ok' ? `${mb(a.sizeBytes)}${a.warning ? ` (${a.warning})` : ''}` : `FAILED: ${a.warning}`,
          inline: true,
        })).slice(0, 25),
        timestamp: finishedAt.toISOString(),
      }],
    });
  }
}

// On-disk size of a directory in bytes, via `du -sk` (POSIX; block usage, which
// is what "how much disk is this eating" means). Returns 0 when the path is
// missing. -sk (kilobytes) works on both GNU and busybox du.
function duBytes(path: string): Promise<number> {
  return new Promise(resolve => {
    const child = spawn('du', ['-sk', path], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('error', () => resolve(0));
    child.on('close', () => {
      const kb = Number(out.trim().split(/\s+/)[0]);
      resolve(Number.isFinite(kb) ? kb * 1024 : 0);
    });
  });
}

// Total/used/free bytes of the filesystem holding `path`. `bavail` is the space
// available to an unprivileged user (below the root-reserve), which is the free
// number that actually matters to the container. Returns null if statfs is
// unavailable (added in Node 18.15; older felddy bases may predate it).
async function diskUsage(path: string): Promise<DiskUsage | null> {
  try {
    const s = await statfs(path);
    const totalBytes = s.blocks * s.bsize;
    const freeBytes = s.bavail * s.bsize;
    const usedBytes = totalBytes - freeBytes;
    return { path, totalBytes, freeBytes, usedBytes, usedPercent: totalBytes ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0 };
  } catch {
    return null;
  }
}

function hashFile(path: string): Promise<string | null> {
  return new Promise(resolve => {
    const h = createHash('sha256');
    const s = createReadStream(path);
    s.on('error', () => resolve(null));
    s.on('data', d => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
  });
}

// Collect every file >= minBytes under `dir`, skipping LevelDB stores. A store
// (a world's data/, its settings/users DBs) always holds a CURRENT file; its
// contents are the database, not uploaded art, so descending into it is noise.
async function collectFiles(dir: string, minBytes: number, out: { path: string; size: number }[]): Promise<void> {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  if (entries.some(e => e.isFile() && e.name === 'CURRENT')) return;
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) await collectFiles(full, minBytes, out);
    else if (e.isFile()) {
      const st = await stat(full).catch(() => null);
      if (st && st.size >= minBytes) out.push({ path: full, size: st.size });
    }
  }
}

// Byte-identical files across `roots` — the classic Foundry bloat of players
// re-uploading the same token/map. Files are grouped by size first so only ones
// that share a size (the only ones that can collide) are ever hashed; wasted
// bytes count every copy past the first.
async function findDuplicates(roots: string[], minBytes: number): Promise<Omit<DuplicateReport, 'scanned'>> {
  const files: { path: string; size: number }[] = [];
  for (const root of roots) await collectFiles(root, minBytes, files);

  const bySize = new Map<number, { path: string; size: number }[]>();
  for (const f of files) {
    let g = bySize.get(f.size);
    if (!g) bySize.set(f.size, g = []);
    g.push(f);
  }

  const byHash = new Map<string, { size: number; paths: string[] }>();
  for (const group of bySize.values()) {
    if (group.length < 2) continue;
    for (const f of group) {
      const hash = await hashFile(f.path);
      if (!hash) continue;
      const g = byHash.get(hash) ?? { size: f.size, paths: [] };
      g.paths.push(f.path);
      byHash.set(hash, g);
    }
  }

  let wastedBytes = 0;
  const dupGroups: DuplicateReport['top'] = [];
  for (const [hash, g] of byHash) {
    if (g.paths.length < 2) continue;
    wastedBytes += g.size * (g.paths.length - 1);
    dupGroups.push({ hash, sizeBytes: g.size, count: g.paths.length, paths: g.paths.sort() });
  }
  dupGroups.sort((a, b) => b.sizeBytes * (b.count - 1) - a.sizeBytes * (a.count - 1));
  return { groups: dupGroups.length, wastedBytes, top: dupGroups.slice(0, 20) };
}

// Where players upload art: every top-level Data/ dir except package-managed
// code (systems/modules). LevelDB stores nested inside are skipped by the walk.
async function duplicateScanRoots(): Promise<string[]> {
  const skip = new Set(['systems', 'modules']);
  const entries = await readdir(FOUNDRY_DATA, { withFileTypes: true }).catch(() => []);
  return entries.filter(e => e.isDirectory() && !skip.has(e.name)).map(e => join(FOUNDRY_DATA, e.name));
}

async function runBloat(cfg: BloatConfig, status: StatusFile): Promise<void> {
  const historyLength = Math.max(1, Math.min(3650, Math.floor(cfg.historyLength ?? 90)));
  const webhookUrl = await resolveWebhookUrl(cfg);
  log('Scanning Data/ for asset bloat…');

  const prev = status.bloat?.history?.[0]?.directories ?? {};
  const prevWorlds = new Map((status.bloat?.worlds ?? []).map(w => [w.id, w.bytes]));

  const topEntries = await readdir(FOUNDRY_DATA, { withFileTypes: true }).catch(() => []);
  const directories: BloatStatus['directories'] = [];
  for (const e of topEntries) {
    if (!e.isDirectory()) continue;
    const bytes = await duBytes(join(FOUNDRY_DATA, e.name));
    directories.push({ path: e.name, bytes, deltaBytes: bytes - (prev[e.name] ?? bytes) });
  }
  directories.sort((a, b) => b.bytes - a.bytes);

  const worldEntries = await readdir(WORLDS_DIR, { withFileTypes: true }).catch(() => []);
  const worlds: BloatStatus['worlds'] = [];
  for (const e of worldEntries) {
    if (!e.isDirectory()) continue;
    const bytes = await duBytes(join(WORLDS_DIR, e.name));
    worlds.push({ id: e.name, bytes, deltaBytes: bytes - (prevWorlds.get(e.name) ?? bytes) });
  }
  worlds.sort((a, b) => b.bytes - a.bytes);

  const disk = await diskUsage(DATA_DIR);
  const lowSpace = !!disk && (
    (cfg.minFreePercent !== undefined && 100 - disk.usedPercent < cfg.minFreePercent) ||
    (cfg.minFreeBytes !== undefined && disk.freeBytes < cfg.minFreeBytes)
  );

  let duplicates: DuplicateReport | null = null;
  if (cfg.duplicateScan !== false) {
    const minBytes = Math.max(1, Math.floor(cfg.duplicateMinBytes ?? 64 * 1024));
    const roots = cfg.scanDirs?.length ? cfg.scanDirs : await duplicateScanRoots();
    duplicates = { scanned: true, ...(await findDuplicates(roots, minBytes)) };
  }

  const totalBytes = directories.reduce((n, d) => n + d.bytes, 0);
  const scanAt = new Date().toISOString();
  const history = status.bloat?.history ?? [];
  history.unshift({ scanAt, totalBytes, directories: Object.fromEntries(directories.map(d => [d.path, d.bytes])) });

  status.bloat = {
    enabled: true,
    schedule: { hour: clampHour(cfg.hour, BLOAT_HOUR), intervalDays: clampDays(cfg.intervalDays) },
    dataDir: FOUNDRY_DATA,
    lastScanAt: scanAt,
    totalBytes,
    directories,
    worlds,
    disk,
    lowSpace,
    duplicates,
    webhookConfigured: !!webhookUrl,
    history: history.slice(0, historyLength),
  };

  const prevTotal = status.bloat.history[1]?.totalBytes;
  log(`Asset bloat: ${mb(totalBytes)} total${prevTotal !== undefined ? ` (${deltaMb(totalBytes - prevTotal)} since last scan)` : ''}`);
  if (disk) log(`Disk: ${mb(disk.usedBytes)} used of ${mb(disk.totalBytes)} (${mb(disk.freeBytes)} free)${lowSpace ? ' — LOW SPACE' : ''}`);
  if (duplicates && duplicates.groups > 0) log(`Duplicate uploads: ${duplicates.groups} group(s), ${mb(duplicates.wastedBytes)} wasted`);

  if (webhookUrl) {
    const lines = [`Total Data/ size: **${mb(totalBytes)}**`];
    if (prevTotal !== undefined) lines.push(`Change since last scan: **${deltaMb(totalBytes - prevTotal)}**`);
    if (disk) lines.push(`Disk: **${mb(disk.freeBytes)} free** of ${mb(disk.totalBytes)} (${disk.usedPercent}% used)`);
    if (duplicates && duplicates.groups > 0) lines.push(`Duplicate uploads: **${duplicates.groups} group(s), ${mb(duplicates.wastedBytes)} wasted**`);
    if (lowSpace) lines.push('**Storage is running low — free up space or expand the volume.**');
    await postDiscord(webhookUrl, {
      username: 'Quicksilver Storage',
      embeds: [{
        title: lowSpace ? 'Storage report — LOW SPACE' : 'Storage report',
        description: lines.join('\n'),
        color: lowSpace ? 0xe74c3c : 0x3498db,
        fields: directories.filter(d => d.bytes > 0).slice(0, 12).map(d => ({
          name: d.path,
          value: `${mb(d.bytes)} (${deltaMb(d.deltaBytes)})`,
          inline: true,
        })),
        timestamp: scanAt,
      }],
    });
  }
}

function clampHour(hour: number | undefined, fallback: number): number {
  const n = Math.floor(Number(hour));
  return Number.isFinite(n) && n >= 0 && n <= 23 ? n : fallback;
}

function clampDays(days: number | undefined): number {
  return Math.max(1, Math.floor(days ?? 1));
}

function clampRetention(retention: number | undefined): number {
  return Math.max(1, Math.min(60, Math.floor(retention ?? 7)));
}

// Baseline status reflecting config even before the first run, so the module
// can show "configured, not yet run" instead of nothing. A disabled job is
// null (dropping any stale block); an enabled job reuses the existing block —
// which carries the last run/history — so a cycle where the job isn't due
// doesn't wipe it; runBackup/runBloat overwrite it when they do run.
function baseStatus(config: Config, existing: StatusFile | null): StatusFile {
  const b = config.backups;
  const bl = config.bloatTracking;
  return {
    version: CONTRACT_VERSION,
    generator: 'quicksilvervtt-lite',
    generatedAt: new Date().toISOString(),
    backups: !b?.enabled ? null : existing?.backups ?? {
      enabled: true,
      schedule: { hour: clampHour(b.hour, BACKUP_HOUR), intervalDays: clampDays(b.intervalDays) },
      mode: b.mode === 'mirror' ? 'mirror' : 'archive',
      retention: clampRetention(b.retention),
      outputDir: b.outputDir ?? DEFAULT_BACKUP_DIR,
      worlds: b.worlds ?? ['*'],
      webhookConfigured: !!(b.webhookUrl || b.webhookUrlFile),
      lastRun: null,
      archives: [],
      history: [],
    },
    bloat: !bl?.enabled ? null : existing?.bloat ?? {
      enabled: true,
      schedule: { hour: clampHour(bl.hour, BLOAT_HOUR), intervalDays: clampDays(bl.intervalDays) },
      dataDir: FOUNDRY_DATA,
      lastScanAt: null,
      totalBytes: 0,
      directories: [],
      worlds: [],
      disk: null,
      lowSpace: false,
      duplicates: null,
      webhookConfigured: !!(bl.webhookUrl || bl.webhookUrlFile),
      history: [],
    },
  };
}

async function runOnce(force: boolean): Promise<void> {
  const config = await loadConfig();
  const backups = config.backups;
  const bloat = config.bloatTracking;
  const now = Date.now();
  const state = await loadState();
  const status = baseStatus(config, await loadStatus());

  let ran = false;
  if (backups?.enabled && (force || isDue(state.backups.lastRunAt, clampHour(backups.hour, BACKUP_HOUR), clampDays(backups.intervalDays), now))) {
    try { await runBackup(backups, status); } catch (err) { log(`Backup run failed: ${err instanceof Error ? err.message : String(err)}`); }
    state.backups.lastRunAt = now;
    ran = true;
  }
  if (bloat?.enabled && (force || isDue(state.bloat.lastRunAt, clampHour(bloat.hour, BLOAT_HOUR), clampDays(bloat.intervalDays), now))) {
    try { await runBloat(bloat, status); } catch (err) { log(`Bloat scan failed: ${err instanceof Error ? err.message : String(err)}`); }
    state.bloat.lastRunAt = now;
    ran = true;
  }

  // Write the status file when something ran, or to bootstrap it so the module
  // sees the configured schedule before the first run happens.
  if (ran || !await pathExists(STATUS_PATH)) await writeStatus(status);
  if (ran) await saveState(state);
}

async function* walkFiles(root: string, rel = ''): AsyncGenerator<[string, string]> {
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    const r = rel ? join(rel, e.name) : e.name;
    if (e.isDirectory()) yield* walkFiles(root, r);
    else if (e.isFile()) yield [join(root, r), r];
  }
}

// Export a world as a portable zip whose single top-level entry is <id>/ — the
// drop-in shape Foundry and The Forge's Import World both accept.
async function exportWorld(worldId: string, outputDir: string): Promise<{ file: string; bytes: number }> {
  const worldDir = join(WORLDS_DIR, worldId);
  if (!await pathExists(join(worldDir, 'world.json'))) throw new Error(`no world '${worldId}' at ${worldDir}`);
  await mkdir(outputDir, { recursive: true });
  const file = join(outputDir, `${worldId}.${stamp()}.zip`);
  const tmp = `${file}.tmp`;
  const zip = new yazl.ZipFile();
  for await (const [abs, rel] of walkFiles(worldDir)) zip.addFile(abs, `${worldId}/${rel.split(sep).join('/')}`);
  try {
    await new Promise<void>((resolve, reject) => {
      const out = createWriteStream(tmp);
      out.on('error', reject).on('close', () => resolve());
      zip.outputStream.on('error', reject).pipe(out);
      zip.end();
    });
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  await rename(tmp, file);
  const bytes = (await stat(file)).size;
  log(`Exported world '${worldId}' → ${file} (${(bytes / 1e6).toFixed(1)} MB)`);
  return { file, bytes };
}

async function exportOutputDir(): Promise<string> {
  const cfg = await loadConfig();
  return cfg.export?.outputDir ?? join(DATA_DIR, 'quicksilver-exports');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes('--interval')) { console.log(String(CHECK_INTERVAL_SECONDS)); return; }
  if (args.includes('--enabled')) {
    const config = await loadConfig();
    process.exit(config.backups?.enabled || config.bloatTracking?.enabled ? 0 : 1);
  }

  const exportIdx = args.indexOf('--export-world');
  if (exportIdx !== -1) {
    const id = args[exportIdx + 1];
    if (!id) { console.error('[quicksilver] --export-world requires a world id'); process.exit(2); }
    await exportWorld(id, await exportOutputDir());
    return;
  }
  if (args.includes('--export')) {
    const dir = await exportOutputDir();
    for (const id of await resolveBackupWorlds({})) await exportWorld(id, dir);
    return;
  }

  await runOnce(args.includes('--force'));
}

if (require.main === module) {
  main().catch(err => {
    console.error('[quicksilver] Maintenance run failed:', err);
    process.exit(1);
  });
}

export { isDue, rotate, archiveDir, mirrorDir, runOnce, baseStatus, resolveBackupWorlds, diskUsage, findDuplicates, exportWorld, STATUS_PATH };
export type { Config, StatusFile, BackupStatus, BloatStatus };
