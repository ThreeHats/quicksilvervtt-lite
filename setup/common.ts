// Shared between setup.ts, backup.ts, and bootstrap.ts: the data-dir/config-path
// env contract, config loading, and zip extraction.

import unzipper from 'unzipper';
import { stat, readFile, mkdir } from 'fs/promises';

const DATA_DIR = process.env.FOUNDRY_DATA ?? '/data';
const CONFIG_PATH = process.env.QUICKSILVER_CONFIG ?? '/foundry-config.json';

async function pathExists(p: string): Promise<boolean> {
  return stat(p).then(() => true).catch(() => false);
}

// Parsed foundry-config.json, or null when absent or malformed. If the host file
// doesn't exist, Docker bind-mounts a directory instead — guard against that by
// checking it's actually a regular file.
async function readConfigFile(): Promise<unknown> {
  try {
    const s = await stat(CONFIG_PATH).catch(() => null);
    if (!s?.isFile()) return null;
    return JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
  } catch {
    return null;
  }
}

// Extract a local zip via its central directory — robust to data-descriptor
// archives that a streaming parse silently truncates.
async function extractZip(zipPath: string, destDir: string): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const archive = await unzipper.Open.file(zipPath);
  await archive.extract({ path: destDir });
}

export { DATA_DIR, CONFIG_PATH, pathExists, readConfigFile, extractZip };
