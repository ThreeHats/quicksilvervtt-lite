// The config schema and its validator. `pnpm run schema` writes this object to
// foundry-config.schema.json, which ships in the repo, in the image and with each
// release. The image carries three runtime dependencies on purpose, so the draft
// 2020-12 subset the schema uses is interpreted here instead of pulling a
// validator in. An unknown keyword throws, so the schema and this reader cannot
// drift apart.
//
// Unknown *config* keys stay legal (the shipped example carries prose keys), and
// a property is only checked when it is present, so an older image never rejects
// a config written for a newer one. A declared property with the value `null`
// counts as absent, thus a generator can write `null` for a value it leaves out.
// Free-form objects (`settings`) keep their `null` values.

type Node = Record<string, unknown>;

// A world id becomes a directory name, thus the pattern refuses `.` and `..`.
export const SLUG_PATTERN = '^(?!\\.{1,2}$)[A-Za-z0-9_.-]+$';
const SLUG = new RegExp(SLUG_PATTERN);

export function isSlug(value: unknown): value is string {
  return typeof value === 'string' && SLUG.test(value);
}

// Increase only when a change can refuse a config that the previous version
// accepted. A new optional key does not change it.
export const SCHEMA_VERSION = 1;

export const CONFIG_SCHEMA: Node = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://raw.githubusercontent.com/ThreeHats/quicksilvervtt-lite/main/setup/foundry-config.schema.json',
  'x-schema-version': SCHEMA_VERSION,
  title: 'quicksilvervtt-lite foundry-config.json',
  $comment: 'Unknown keys are allowed on purpose: the shipped example carries prose keys (modulesExample, comment), and a newer generator must not fail an older image. Rules for a generator (null values, the slug rule, x-schema-version): https://github.com/ThreeHats/quicksilvervtt-lite#config-file-contract',
  type: 'object',
  properties: {
    world: { $ref: '#/$defs/world' },
    worlds: { type: 'array', items: { $ref: '#/$defs/world' } },
    system: { $ref: '#/$defs/package' },
    systems: { type: 'array', items: { $ref: '#/$defs/package' } },
    modules: { type: 'array', items: { $ref: '#/$defs/package' } },
    bundles: { type: 'array', items: { $ref: '#/$defs/bundle' } },
    users: { type: 'array', items: { $ref: '#/$defs/user' } },
    settings: { type: 'object' },
    import: {
      type: 'object',
      properties: { rewriteForgeAssets: { type: 'boolean' } },
    },
    export: {
      type: 'object',
      properties: { outputDir: { type: 'string' } },
    },
    backups: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        hour: { type: 'integer', minimum: 0, maximum: 23 },
        intervalDays: { type: 'integer', minimum: 1 },
        retention: { type: 'integer', minimum: 1 },
        worlds: { type: 'array', items: { type: 'string' } },
        outputDir: { type: 'string' },
        includeFullData: { type: 'boolean' },
        mode: { enum: ['archive', 'mirror'] },
        compression: { enum: ['gzip', 'zstd', 'none'] },
        webhookUrl: { type: 'string' },
        webhookUrlFile: { type: 'string' },
      },
    },
    bloatTracking: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        hour: { type: 'integer', minimum: 0, maximum: 23 },
        intervalDays: { type: 'integer', minimum: 1 },
        historyLength: { type: 'integer', minimum: 1 },
        minFreePercent: { type: 'number', minimum: 0, maximum: 100 },
        minFreeBytes: { type: 'integer', minimum: 0 },
        duplicateScan: { type: 'boolean' },
        duplicateMinBytes: { type: 'integer', minimum: 0 },
        scanDirs: { type: 'array', items: { type: 'string' } },
        webhookUrl: { type: 'string' },
        webhookUrlFile: { type: 'string' },
      },
    },
  },
  $defs: {
    world: {
      type: 'object',
      required: ['id'],
      properties: {
        id: {
          type: 'string',
          pattern: SLUG_PATTERN,
          description: 'World id; becomes a directory name under Data/worlds.',
        },
        title: { type: 'string' },
        system: { type: 'string', pattern: SLUG_PATTERN },
        description: { type: 'string' },
        users: { type: 'array', items: { $ref: '#/$defs/user' } },
        settings: { type: 'object' },
      },
    },
    package: {
      type: 'object',
      required: ['manifest'],
      properties: {
        manifest: { type: 'string', description: 'URL of the package manifest (system.json / module.json).' },
        version: {
          type: 'string',
          description: 'Pin. The install fails when the manifest, or a package already on disk, holds another version.',
        },
      },
    },
    bundle: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        server: { type: 'string' },
        manifest: { type: 'string' },
        token: { type: 'string' },
        tokenFile: { type: 'string' },
      },
    },
    user: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string' },
        password: { type: 'string' },
        role: { enum: [1, 2, 3, 4], description: '1 player, 2 trusted, 3 assistant GM, 4 GM.' },
      },
    },
  },
};

// Carry no constraint; skipped without a look.
const ANNOTATIONS = new Set(['$schema', '$id', '$defs', '$comment', 'title', 'description', 'x-schema-version']);

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'null': return value === null;
    default: throw new Error(`schema uses an unsupported type '${type}'`);
  }
}

function resolveRef(ref: string): Node {
  const name = /^#\/\$defs\/([^/]+)$/.exec(ref)?.[1];
  const def = name ? CONFIG_SCHEMA.$defs as Record<string, Node> | undefined : undefined;
  const target = name && def ? def[name] : undefined;
  if (!target) throw new Error(`schema uses an unresolvable $ref '${ref}'`);
  return target;
}

function check(value: unknown, node: Node, path: string, errors: string[]): void {
  const at = (p: string) => p || 'the config root';

  for (const keyword of Object.keys(node)) {
    if (ANNOTATIONS.has(keyword)) continue;
    switch (keyword) {
      case '$ref':
        check(value, resolveRef(node.$ref as string), path, errors);
        break;

      case 'type': {
        const type = node.type as string;
        if (!matchesType(value, type)) {
          errors.push(`${at(path)} must be ${/^[aeiou]/.test(type) ? 'an' : 'a'} ${type}`);
          return; // every further keyword assumes the type held
        }
        break;
      }

      case 'enum':
        if (!(node.enum as unknown[]).includes(value as never)) {
          errors.push(`${at(path)} must be one of ${(node.enum as unknown[]).map(v => JSON.stringify(v)).join(', ')}`);
        }
        break;

      case 'pattern':
        if (typeof value === 'string' && !new RegExp(node.pattern as string).test(value)) {
          const rule = node.pattern === SLUG_PATTERN ? ". Use only letters, digits, '_', '.' and '-'." : '';
          errors.push(`${at(path)} must match ${node.pattern}${rule}`);
        }
        break;

      case 'minimum':
        if (typeof value === 'number' && value < (node.minimum as number)) errors.push(`${at(path)} must be at least ${node.minimum}`);
        break;

      case 'maximum':
        if (typeof value === 'number' && value > (node.maximum as number)) errors.push(`${at(path)} must be at most ${node.maximum}`);
        break;

      case 'required':
        for (const key of node.required as string[]) {
          if ((value as Node)?.[key] == null) errors.push(`${at(path)} is missing '${key}'`);
        }
        break;

      case 'properties':
        for (const [key, sub] of Object.entries(node.properties as Record<string, Node>)) {
          const child = (value as Node)?.[key];
          if (child != null) check(child, sub, path ? `${path}.${key}` : key, errors);
        }
        break;

      case 'items':
        if (Array.isArray(value)) {
          value.forEach((item, i) => check(item, node.items as Node, `${path}[${i}]`, errors));
        }
        break;

      default:
        throw new Error(`schema uses an unsupported keyword '${keyword}'`);
    }
  }
}

// Every reason the config is invalid, in reading order. Empty means it is valid.
export function validateConfig(config: unknown): string[] {
  const errors: string[] = [];
  check(config, CONFIG_SCHEMA, '', errors);
  return errors;
}

function dropNulls(value: unknown, node: Node): unknown {
  if (node.$ref) return dropNulls(value, resolveRef(node.$ref as string));
  if (Array.isArray(value) && node.items) return value.map(item => dropNulls(item, node.items as Node));
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !node.properties) return value;
  const out: Node = { ...(value as Node) };
  for (const [key, sub] of Object.entries(node.properties as Record<string, Node>)) {
    if (out[key] === null) delete out[key];
    else if (out[key] !== undefined) out[key] = dropNulls(out[key], sub);
  }
  return out;
}

// A copy of a valid config without the declared properties that are `null`.
// Thus the readers see the same config as when those keys are not there.
export function withoutNulls(config: unknown): unknown {
  return dropNulls(config, CONFIG_SCHEMA);
}

// The values that `qsl config export` hides. `[]` steps into each array item.
export const SECRET_PATHS = [
  'users[].password',
  'world.users[].password',
  'worlds[].users[].password',
  'bundles[].token',
  'backups.webhookUrl',
  'bloatTracking.webhookUrl',
];

export const REDACTED = '<redacted>';

function walkSecret(value: unknown, parts: string[], path: string, visit: (path: string, holder: Node, key: string) => void): void {
  if (typeof value !== 'object' || value === null) return;
  const [head, ...rest] = parts;
  const key = head.endsWith('[]') ? head.slice(0, -2) : head;
  const child = (value as Node)[key];
  const at = path ? `${path}.${key}` : key;
  if (head.endsWith('[]')) {
    if (Array.isArray(child)) child.forEach((item, i) => walkSecret(item, rest, `${at}[${i}]`, visit));
  } else if (rest.length) {
    walkSecret(child, rest, at, visit);
  } else if (typeof child === 'string' && child !== '') {
    visit(at, value as Node, key);
  }
}

function eachSecret(config: unknown, visit: (path: string, holder: Node, key: string) => void): void {
  for (const spec of SECRET_PATHS) walkSecret(config, spec.split('.'), '', visit);
}

// A copy of the config with each secret value replaced by REDACTED.
export function redactSecrets<T>(config: T): T {
  const copy = structuredClone(config);
  eachSecret(copy, (_path, holder, key) => { holder[key] = REDACTED; });
  return copy;
}

// The secret paths that hold REDACTED, for example `users[0].password`.
export function redactedSecretPaths(config: unknown): string[] {
  const paths: string[] = [];
  eachSecret(config, (path, holder, key) => { if (holder[key] === REDACTED) paths.push(path); });
  return paths;
}
