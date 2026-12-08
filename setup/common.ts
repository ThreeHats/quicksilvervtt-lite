// Shared between setup.ts, backup.ts, and bootstrap.ts: the data-dir/config-path
// env contract, config loading, atomic writes, and zip extraction.

import unzipper from 'unzipper';
import { stat, readFile, writeFile, mkdir, rm, rename } from 'fs/promises';
import { validateConfig, withoutNulls } from './schema';

const DATA_DIR = process.env.FOUNDRY_DATA ?? '/data';
const CONFIG_PATH = process.env.QUICKSILVER_CONFIG ?? '/foundry-config.json';

// A config that cannot be used. Fatal: a malformed config that fell back to the
// defaults booted a stray world and reported success.
class ConfigError extends Error { name = 'ConfigError'; }

async function pathExists(p: string): Promise<boolean> {
  return stat(p).then(() => true).catch(() => false);
}

// Parsed foundry-config.json, or null when there is none. If the host file
// doesn't exist, Docker bind-mounts a directory instead — guard against that by
// checking it's actually a regular file. A file that IS there but cannot be
// parsed or fails the schema throws, so the boot stops on the real reason.
async function readConfigFile(): Promise<unknown> {
  const s = await stat(CONFIG_PATH).catch(() => null);
  if (!s?.isFile()) return null;

  let text: string;
  try { text = await readFile(CONFIG_PATH, 'utf8'); }
  catch (err) { throw new ConfigError(`cannot read ${CONFIG_PATH}: ${err instanceof Error ? err.message : String(err)}`); }

  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch (err) { throw new ConfigError(`${CONFIG_PATH} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`); }

  const errors = validateConfig(parsed);
  if (errors.length) throw new ConfigError(`${CONFIG_PATH} does not match the config schema:\n  - ${errors.join('\n  - ')}`);
  return withoutNulls(parsed);
}

// Write through a sibling .tmp and rename, thus an interrupted write cannot
// truncate the file. 'wx' refuses a link planted at the .tmp path.
async function writeFileAtomic(path: string, data: string, mode?: number): Promise<void> {
  const tmp = `${path}.tmp`;
  await rm(tmp, { force: true });
  await writeFile(tmp, data, { mode, flag: 'wx' });
  await rename(tmp, path);
}

// Extract a local zip via its central directory — robust to data-descriptor
// archives that a streaming parse silently truncates.
async function extractZip(zipPath: string, destDir: string): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const archive = await unzipper.Open.file(zipPath);
  await archive.extract({ path: destDir });
}

export { DATA_DIR, CONFIG_PATH, ConfigError, pathExists, readConfigFile, writeFileAtomic, extractZip };
