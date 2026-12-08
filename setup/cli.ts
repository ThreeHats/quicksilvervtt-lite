// `qsl config export` and `qsl config init`. The image runs it through the `qsl`
// wrapper in /usr/local/bin.

import { randomBytes } from 'crypto';
import { link, readFile, rename, rm, writeFile } from 'fs/promises';
import { basename, dirname, join } from 'path';
import { parseArgs } from 'util';
import { DATA_DIR } from './common';
import { isSlug, redactSecrets, validateConfig } from './schema';
import { DEFAULT_SYSTEM_MANIFESTS, EFFECTIVE_CONFIG_FILENAME, detectFoundryVersion } from './setup';

const USAGE = `Usage:
  qsl config export [--out <file>] [--with-secrets]
  qsl config init --world <id> [--title <text>] [--system <id>] [--system-manifest <url>]
                  [--system-version <v>] [--module <manifest-url>]... [--gm-password-file <path>|-]
                  [--out <file>] [--force]
`;

interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  stdin: () => Promise<string>;
}

class CliError extends Error {}

// An existing file keeps its mode when you write to it, and a failed write leaves
// part of the text. Thus the text goes to a new 0600 file, and only a complete
// file moves into place. link() refuses a target that exists, rename() replaces it.
async function emit(text: string, out: string | undefined, io: Io, overwrite: boolean) {
  if (!out) {
    io.stdout(text);
    return;
  }
  const tmp = join(dirname(out), `.${basename(out)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, text, { mode: 0o600, flag: 'wx' });
    if (overwrite) {
      await rename(tmp, out);
    } else {
      await link(tmp, out);
      await rm(tmp, { force: true });
    }
  } catch (err) {
    await rm(tmp, { force: true });
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new CliError(`${out} exists. Use --force to replace it.`);
    throw err;
  }
}

async function exportConfig(args: string[], io: Io) {
  const { values } = parseArgs({
    args,
    options: { out: { type: 'string' }, 'with-secrets': { type: 'boolean' } },
  });
  let text: string;
  try {
    text = await readFile(join(DATA_DIR, EFFECTIVE_CONFIG_FILENAME), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new CliError('No boot has run. Start the container once, then run this command again.');
    }
    throw err;
  }
  const config: unknown = JSON.parse(text);
  const shown = values['with-secrets'] ? config : redactSecrets(config);
  await emit(JSON.stringify(shown, null, 2) + '\n', values.out, io, true);
  if (!values['with-secrets']) {
    io.stderr('The export does not redact settings values or manifest URLs. Examine them before you share the export.\n');
  }
}

// The boot reads the installed version. Before the first boot there is no
// installation, so FOUNDRY_VERSION is the fallback.
async function installedFoundryVersion(): Promise<string> {
  try {
    return (await detectFoundryVersion()).full;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return process.env.FOUNDRY_VERSION ?? '';
  }
}

// Lower case, spaces to '-', and every other character that a slug refuses removed.
function worldIdFrom(name: string): string {
  return name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9_.-]/g, '');
}

async function initConfig(args: string[], io: Io) {
  const { values } = parseArgs({
    args,
    options: {
      world: { type: 'string' },
      title: { type: 'string' },
      system: { type: 'string' },
      'system-manifest': { type: 'string' },
      'system-version': { type: 'string' },
      module: { type: 'string', multiple: true },
      'gm-password-file': { type: 'string' },
      out: { type: 'string' },
      force: { type: 'boolean' },
    },
  });
  if (!values.world) throw new CliError('Give the world with --world <id>.');
  const id = isSlug(values.world) ? values.world : worldIdFrom(values.world);
  if (!isSlug(id)) {
    throw new CliError(`Cannot make a world id from '${values.world}'. Use only letters, digits, '_', '.' and '-'.`);
  }

  const system = values.system ?? 'dnd5e';
  if (!isSlug(system)) throw new CliError(`The system id '${system}' is not valid. Use only letters, digits, '_', '.' and '-'.`);
  let manifest = values['system-manifest'];
  if (!manifest) {
    if (system !== 'dnd5e') throw new CliError(`Give the manifest of the system '${system}' with --system-manifest <url>.`);
    const foundryVersion = await installedFoundryVersion();
    manifest = DEFAULT_SYSTEM_MANIFESTS[foundryVersion.split('.')[0]];
    if (!manifest) {
      throw new CliError(`The Foundry version of this image is not known ('${foundryVersion}'). Give the system manifest with --system-manifest <url>.`);
    }
  }

  let password: string | undefined;
  const passwordFile = values['gm-password-file'];
  if (passwordFile !== undefined) {
    const raw = passwordFile === '-' ? await io.stdin() : await readFile(passwordFile, 'utf8');
    password = raw.replace(/[\r\n]+$/, '');
    if (!password) throw new CliError(`The GM password from ${passwordFile === '-' ? 'stdin' : passwordFile} is empty. Give a password, or remove --gm-password-file.`);
  }

  const modules = values.module ?? [];
  const config = {
    world: { id, title: values.title ?? values.world, system },
    system: { manifest, ...(values['system-version'] ? { version: values['system-version'] } : {}) },
    modules: modules.map(m => ({ manifest: m })),
    ...(password !== undefined ? { users: [{ name: 'Gamemaster', role: 4, password }] } : {}),
  };
  const errors = validateConfig(config);
  if (errors.length) throw new CliError(`The new config is not valid:\n  - ${errors.join('\n  - ')}`);

  await emit(JSON.stringify(config, null, 2) + '\n', values.out, io, values.force ?? false);
  io.stderr(`World id: ${id}\n`);
}

// The exit code: 0 for success, 1 for an error, 2 for a usage error.
export async function run(argv: string[], io: Io): Promise<number> {
  const [group, command, ...args] = argv;
  if (group === undefined || group === '--help' || group === 'help') {
    (group === undefined ? io.stderr : io.stdout)(USAGE);
    return group === undefined ? 2 : 0;
  }
  try {
    if (group === 'config' && command === 'export') await exportConfig(args, io);
    else if (group === 'config' && command === 'init') await initConfig(args, io);
    else {
      io.stderr(USAGE);
      return 2;
    }
    return 0;
  } catch (err) {
    if (err instanceof CliError) {
      io.stderr(`qsl: ${err.message}\n`);
      return 1;
    }
    if ((err as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS')) {
      io.stderr(`qsl: ${(err as Error).message}\n${USAGE}`);
      return 2;
    }
    io.stderr(`qsl: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

if (require.main === module) {
  run(process.argv.slice(2), {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
    stdin: readStdin,
  }).then(code => { process.exitCode = code; });
}
