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
import { mkdir, readdir, stat, readFile, writeFile, rm, rename } from 'fs/promises';
import { join } from 'path';
import { DATA_DIR, pathExists, readConfigFile } from './common';

interface BackupConfig {
  enabled?: boolean;
  hour?: number;             // local hour 0-23 to run the daily job
  intervalDays?: number;     // run every N days (default 1)
  retention?: number;        // archives kept per world (slot ring, default 7)
  worlds?: string[];         // world ids, or ["*"]/omitted for all worlds
  outputDir?: string;        // where archives land (mount a volume here)
  includeFullData?: boolean; // also archive all of Data/ (heavy; default off)
  compression?: 'gzip' | 'zstd' | 'none';
  webhookUrl?: string;
  webhookUrlFile?: string;   // read the webhook URL from a file (docker secret)
}

interface BloatConfig {
  enabled?: boolean;
  hour?: number;
  intervalDays?: number;
  historyLength?: number;    // samples kept in the status file (default 90)
  webhookUrl?: string;
  webhookUrlFile?: string;
}

interface Config {
  backups?: BackupConfig;
  bloatTracking?: BloatConfig;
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

// ── Scheduling ────────────────────────────────────────────────────────────────
// A job is due once the local clock passes the configured hour on the day it
// next comes around (intervalDays after the last run). A never-run job is
// treated as if it last ran a full interval ago, so it fires at the next
// scheduled hour rather than immediately at container start.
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
  await writeFile(STATE_PATH, JSON.stringify(state, null, 2));
}

// ── Status file (the module-facing contract) ──────────────────────────────────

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

interface BloatStatus {
  enabled: boolean;
  schedule: { hour: number; intervalDays: number };
  dataDir: string;
  lastScanAt: string | null;
  totalBytes: number;
  directories: { path: string; bytes: number; deltaBytes: number }[];
  worlds: { id: string; bytes: number; deltaBytes: number }[];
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
  await writeFile(STATUS_PATH, JSON.stringify(status, null, 2));
}

// ── Discord ───────────────────────────────────────────────────────────────────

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

// ── Archiving ─────────────────────────────────────────────────────────────────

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

// tar piped into zstd, spawned without a shell (world ids/paths are never
// shell-parsed) and with BOTH exit codes observed — a `sh -c` pipeline reports
// only zstd's, recording a truncated archive as ok when tar fails. Returns
// tar's exit code (so 1 keeps its live-world-warning meaning), folded to >=2
// when zstd fails.
function runTarZstd(parent: string, name: string, tmp: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const tar = spawn('tar', ['-cf', '-', '-C', parent, name], { stdio: ['ignore', 'pipe', 'inherit'] });
    const zstd = spawn('zstd', ['-q', '-o', tmp], { stdio: ['pipe', 'ignore', 'inherit'] });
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

// Archives one directory. tar exit 1 means "files changed while reading" — on a
// live world the LevelDB files can shift mid-archive, so it's surfaced as a
// warning, not a failure (a byte-consistent backup needs the world stopped;
// see README). Any higher exit code is a real failure.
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

  if (code >= 2) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw new Error(`tar exited ${code} archiving ${name}`);
  }
  await rename(tmp, file);
  const size = (await stat(file)).size;
  return { file, sizeBytes: size, warning: code === 1 ? 'some files changed while archiving (live world)' : null };
}

// Slot-ring retention: keep the newest N archives for each scope (a world id or
// "full-data"), deleting the rest. Real deletion is available host-side, so the
// ring is just "newest N by name" — timestamped names sort chronologically.
async function rotate(outputDir: string, scope: string, keep: number): Promise<string[]> {
  const entries = (await readdir(outputDir).catch(() => [] as string[]))
    .filter(f => f.startsWith(`${scope}.`) && /\.tar(\.gz|\.zst)?$/.test(f))
    .sort();
  const survivors = entries.slice(Math.max(0, entries.length - keep));
  for (const stale of entries.slice(0, Math.max(0, entries.length - keep))) {
    await rm(join(outputDir, stale), { force: true }).catch(() => undefined);
  }
  return survivors;
}

async function resolveBackupWorlds(cfg: BackupConfig): Promise<string[]> {
  const configured = (cfg.worlds ?? []).filter(w => w && w !== '*');
  if (configured.length > 0) return configured;
  const entries = await readdir(WORLDS_DIR, { withFileTypes: true }).catch(() => []);
  return entries.filter(e => e.isDirectory()).map(e => e.name);
}

async function runBackup(cfg: BackupConfig, status: StatusFile): Promise<void> {
  const startedAt = new Date();
  const retention = clampRetention(cfg.retention);
  const compression = cfg.compression ?? 'gzip';
  const outputDir = cfg.outputDir ?? DEFAULT_BACKUP_DIR;
  const worlds = await resolveBackupWorlds(cfg);
  const webhookUrl = await resolveWebhookUrl(cfg);

  log(`Running world backup (${worlds.length} world(s)) → ${outputDir}`);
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
      const { file, sizeBytes, warning } = await archiveDir(parent, name, join(outputDir, `${scope}.${at}`), compression);
      runArchives.push({ world: scope, file: file.split('/').pop()!, sizeBytes, status: 'ok', warning });
      log(`Archived '${scope}' → ${file.split('/').pop()} (${mb(sizeBytes)})${warning ? ' [' + warning + ']' : ''}`);
    } catch (err) {
      runArchives.push({ world: scope, file: '', sizeBytes: 0, status: 'failed', warning: err instanceof Error ? err.message : String(err) });
      log(`Backup of '${scope}' FAILED: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const ringScopes = [...worlds, ...(cfg.includeFullData ? ['full-data'] : [])];
  const currentRing: BackupStatus['archives'] = [];
  for (const scope of ringScopes) {
    for (const file of await rotate(outputDir, scope, retention)) {
      const st = await stat(join(outputDir, file)).catch(() => null);
      if (st) currentRing.push({ world: scope, file, sizeBytes: st.size, createdAt: st.mtime.toISOString() });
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
        description: `${runArchives.length} archive(s), ${mb(totalBytes)} total.`,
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

// ── Bloat tracking ─────────────────────────────────────────────────────────────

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
    webhookConfigured: !!webhookUrl,
    history: history.slice(0, historyLength),
  };

  const prevTotal = status.bloat.history[1]?.totalBytes;
  log(`Asset bloat: ${mb(totalBytes)} total${prevTotal !== undefined ? ` (${deltaMb(totalBytes - prevTotal)} since last scan)` : ''}`);

  if (webhookUrl) {
    await postDiscord(webhookUrl, {
      username: 'Quicksilver Bloat',
      embeds: [{
        title: 'Asset bloat report',
        description: `Total Data/ size: **${mb(totalBytes)}**` +
          (prevTotal !== undefined ? `\nChange since last scan: **${deltaMb(totalBytes - prevTotal)}**` : ''),
        color: 0x3498db,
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

// Single source of truth for the schedule/retention defaults: baseStatus
// advertises these in the status file and runOnce schedules with them — they
// must agree.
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

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes('--interval')) { console.log(String(CHECK_INTERVAL_SECONDS)); return; }
  if (args.includes('--enabled')) {
    const config = await loadConfig();
    process.exit(config.backups?.enabled || config.bloatTracking?.enabled ? 0 : 1);
  }
  await runOnce(args.includes('--force'));
}

if (require.main === module) {
  main().catch(err => {
    console.error('[quicksilver] Maintenance run failed:', err);
    process.exit(1);
  });
}

export { isDue, rotate, archiveDir, runOnce, baseStatus, resolveBackupWorlds, STATUS_PATH };
export type { Config, StatusFile, BackupStatus, BloatStatus };
