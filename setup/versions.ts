// Reads and updates `versions.json`, the list of supported Foundry builds. It is also
// a CLI, thus a workflow can read the list without a shell JSON parser.

import { execFile } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

export interface MajorEntry { supported: boolean; node: number }
export interface BuildEntry { build: string; supported: boolean; seen: string }
export interface VersionsFile {
  $comment?: string;
  policy: { keepNewestPerMajor: number };
  majors: Record<string, MajorEntry>;
  builds: BuildEntry[];
}

export class VersionsError extends Error { name = 'VersionsError'; }

// dist/versions.js → the repository root.
const ROOT = join(__dirname, '..', '..');
export const VERSIONS_PATH = join(ROOT, 'versions.json');
const README_PATH = join(ROOT, 'README.md');

// felddy publishes one tag per Foundry build; `<major>.<build>` names only (the
// repo also carries `<major>.<build>.0`, `latest`, branch and sha tags).
const TAGS_URL = 'https://hub.docker.com/v2/repositories/felddy/foundryvtt/tags?page_size=100&ordering=last_updated';
const BUILD_RE = /^\d+\.\d+$/;

const msg = (err: unknown): string => err instanceof Error ? err.message : String(err);

export function versionParts(v: string): number[] { return String(v).split(/[.+-]/).map(n => parseInt(n, 10) || 0); }
export function cmpVersion(a: string, b: string): number {
  const pa = versionParts(a), pb = versionParts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] ?? 0) - (pb[i] ?? 0); if (d) return Math.sign(d); }
  return 0;
}
export const majorOf = (v: string): string => String(versionParts(v)[0] ?? 0);

// Every field is checked here, because a bad versions.json must fail the job that
// reads it rather than publish a mislabelled image.
function validate(raw: unknown, file: string): VersionsFile {
  const fail = (why: string): never => { throw new VersionsError(`${file}: ${why}`); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('must be a JSON object');
  const v = raw as VersionsFile;

  const keep = v.policy?.keepNewestPerMajor;
  if (!Number.isInteger(keep) || keep < 1) fail('policy.keepNewestPerMajor must be a positive integer');
  if (!v.majors || typeof v.majors !== 'object' || Array.isArray(v.majors)) fail('majors must be an object');
  for (const [major, m] of Object.entries(v.majors)) {
    if (!/^\d+$/.test(major)) fail(`major '${major}' is not a number`);
    if (typeof m?.supported !== 'boolean') fail(`majors.${major}.supported must be a boolean`);
    if (!Number.isInteger(m?.node)) fail(`majors.${major}.node must be an integer`);
  }
  if (!Array.isArray(v.builds)) fail('builds must be an array');

  const seen = new Set<string>();
  for (const b of v.builds) {
    if (!BUILD_RE.test(String(b?.build))) fail(`build '${b?.build}' is not a <major>.<build> version`);
    if (seen.has(b.build)) fail(`build '${b.build}' is listed twice`);
    seen.add(b.build);
    if (typeof b.supported !== 'boolean') fail(`builds['${b.build}'].supported must be a boolean`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.seen))) fail(`builds['${b.build}'].seen must be a YYYY-MM-DD date`);
    if (!v.majors[majorOf(b.build)]) fail(`build '${b.build}' has no entry in majors`);
  }
  return v;
}

let cached: VersionsFile | null = null;

export function loadVersions(file: string = VERSIONS_PATH): VersionsFile {
  if (file === VERSIONS_PATH && cached) return cached;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); }
  catch (err) { throw new VersionsError(`cannot read ${file}: ${msg(err)}`); }
  const v = validate(raw, file);
  if (file === VERSIONS_PATH) cached = v;
  return v;
}

// Newest first, and grouped by major because the sort is numeric on both parts.
const byBuildDesc = (a: BuildEntry, b: BuildEntry): number => cmpVersion(b.build, a.build);

export function supportedBuilds(v: VersionsFile = loadVersions()): string[] {
  return [...v.builds].sort(byBuildDesc).filter(b => b.supported).map(b => b.build);
}

// Highest first.
export function supportedMajors(v: VersionsFile = loadVersions()): string[] {
  return Object.entries(v.majors).filter(([, m]) => m.supported).map(([k]) => k).sort((a, b) => Number(b) - Number(a));
}

// The floating tags follow the newest supported build. '' when there is none.
const newestOf = (major: string, v: VersionsFile): string => supportedBuilds(v).find(b => majorOf(b) === major) ?? '';
const latestOf = (v: VersionsFile): string => supportedMajors(v).map(m => newestOf(m, v)).find(Boolean) ?? '';

export function newestBuildOf(major: string, v: VersionsFile = loadVersions()): string {
  if (!v.majors[major]) throw new VersionsError(`Foundry ${major} is not in versions.json`);
  const newest = newestOf(major, v);
  if (!newest) throw new VersionsError(`Foundry ${major} has no supported build in versions.json`);
  return newest;
}

// What `:latest` points at: the newest build of the highest major that has a supported build.
export function latestBuild(v: VersionsFile = loadVersions()): string {
  const latest = latestOf(v);
  if (!latest) throw new VersionsError('no supported build in versions.json');
  return latest;
}

export type Channel = 'release' | 'pre' | 'tag';
export interface MatrixEntry {
  build: string; major: string; node: number; majorTag: boolean; latest: boolean;
  // Tags that the row always pushes.
  tags: string[];
  // The row also pushes `:<build>`, but only when that tag does not exist yet.
  buildTagIfNew: boolean;
  // The row pushes `:<build>-pre`, thus the relay tests its digest.
  pre: boolean;
}

const RELEASE_RE = /^\d+\.\d+\.\d+$/;

// `release` is the manual path. It pushes `:<build>`, `:<major>` and `:latest` as
// versions.json says, and the release-suffixed tags when `rel` is set. A build
// that is not in versions.json yet gets no floating tag. The pull request that
// adds the build moves `:<major>`.
// `pre` is one candidate build. It pushes only `-pre` tags, and `:<build>` only
// when that tag does not exist yet. `:<major>-pre` moves only when no supported
// build of that major is newer, thus a rebuild of an older build keeps it.
// This check reads only versions.json on main. It does not see a build on a
// watch/foundry-* branch. Example: the branch build 14.368 waits. A manual
// `pre` run of 14.367 then moves `:14-pre` back to 14.367.
// `tag` is a release-tag push. It moves no tag that users run. The newest build
// of each major gets its `-pre` tags for the relay run. Each other build gets
// only `:<build>-<rel>`.
export function buildMatrix(names?: string[], v: VersionsFile = loadVersions(), channel: Channel = 'release', rel = ''): MatrixEntry[] {
  if (rel && !RELEASE_RE.test(rel)) throw new VersionsError(`release '${rel}' is not an <x>.<y>.<z> version`);
  if (channel === 'tag' && !rel) throw new VersionsError('channel tag needs a release version');
  if (channel === 'pre' && names?.length !== 1) throw new VersionsError('channel pre takes exactly one build');
  const wanted = names?.length ? names : supportedBuilds(v);
  const latestTag = latestOf(v);
  return wanted.map(build => {
    if (!BUILD_RE.test(build)) throw new VersionsError(`'${build}' is not a <major>.<build> version`);
    const major = majorOf(build);
    const m = v.majors[major];
    if (!m) throw new VersionsError(`build '${build}' has no entry in majors — add Foundry ${major} to versions.json first`);
    const newest = newestOf(major, v);
    const majorTag = build === newest;
    const latest = build === latestTag;
    const row = { build, major, node: m.node, majorTag, latest };
    switch (channel) {
      case 'pre': {
        const tags = [`${build}-pre`];
        if (!newest || cmpVersion(build, newest) >= 0) tags.push(`${major}-pre`);
        return { ...row, tags, buildTagIfNew: true, pre: true };
      }
      case 'tag':
        return majorTag
          ? { ...row, tags: [`${build}-pre`, `${major}-pre`, `${build}-${rel}`, `${major}-${rel}`], buildTagIfNew: false, pre: true }
          : { ...row, tags: [`${build}-${rel}`], buildTagIfNew: false, pre: false };
      case 'release': {
        const tags = [build];
        if (majorTag) tags.push(major);
        if (latest) tags.push('latest');
        if (rel) tags.push(`${build}-${rel}`, ...(majorTag ? [`${major}-${rel}`] : []));
        return { ...row, tags, buildTagIfNew: false, pre: false };
      }
      default: throw new VersionsError(`unknown channel '${channel}' — one of release, pre, tag`);
    }
  });
}

const CHANNELS: Channel[] = ['release', 'pre', 'tag'];

// `matrix [--channel=<c>] [--release=<x.y.z>] [build ...]`
function matrixArgs(args: string[]): { names: string[]; channel: Channel; rel: string } {
  let channel: Channel = 'release', rel = '';
  const names: string[] = [];
  for (const a of args) {
    if (a.startsWith('--channel=')) {
      const c = a.slice('--channel='.length);
      if (!CHANNELS.includes(c as Channel)) throw new VersionsError(`unknown channel '${c}' — one of ${CHANNELS.join(', ')}`);
      channel = c as Channel;
    } else if (a.startsWith('--release=')) rel = a.slice('--release='.length);
    else if (a.startsWith('--')) throw new VersionsError(`unknown option '${a}'`);
    else names.push(a);
  }
  return { names, channel, rel };
}

export interface UpstreamTag { build: string }

// Only a build newer than the newest listed build of its major is new, because the
// upstream list goes back years. Docker Hub `last_updated` changes on each push.
// The window is the newest N supported builds of a major. The retire pass only
// clears `supported`, thus a build that a person turned off stays off. A new
// build outside the window is not added.
export function applyUpstream(v: VersionsFile, tags: UpstreamTag[], today: string = new Date().toISOString().slice(0, 10)): { next: VersionsFile; added: string[]; retired: string[] } {
  const builds = v.builds.map(b => ({ ...b })).sort(byBuildDesc);
  const known = new Set(builds.map(b => b.build));
  const floorOf = new Map(supportedMajors(v).map(major => [major, builds.find(b => majorOf(b.build) === major)?.build ?? '']));
  const added = new Set<string>();

  for (const t of tags) {
    if (!BUILD_RE.test(t.build) || known.has(t.build)) continue;
    const major = majorOf(t.build);
    if (!v.majors[major]?.supported) continue;
    const floor = floorOf.get(major);
    if (floor && cmpVersion(t.build, floor) < 0) continue;
    builds.push({ build: t.build, supported: true, seen: today });
    known.add(t.build);
    added.add(t.build);
  }
  builds.sort(byBuildDesc);

  const retired: string[] = [], dropped = new Set<string>();
  for (const major of supportedMajors(v)) {
    let kept = 0;
    for (const b of builds) {
      if (majorOf(b.build) !== major || !b.supported || ++kept <= v.policy.keepNewestPerMajor) continue;
      b.supported = false;
      if (added.delete(b.build)) dropped.add(b.build);
      else retired.push(b.build);
    }
  }
  return { next: { ...v, builds: builds.filter(b => !dropped.has(b.build)) }, added: [...added].sort(cmpVersion), retired: retired.sort(cmpVersion) };
}

// ── Watch candidates ──────────────────────────────────────────────────────────

export const BASE_DIGEST_LABEL = 'org.opencontainers.image.base.digest';
const LITE_IMAGE = 'threehats/quicksilvervtt-lite';
const FELDDY_IMAGE = 'felddy/foundryvtt';
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

export interface ImageLookup {
  // The index digest of `felddy/foundryvtt:<build>`.
  felddyDigest(build: string): Promise<string>;
  // The base digest label of a lite tag, or null when the tag or the label does not exist.
  baseLabel(tag: string): Promise<string | null>;
}

export interface Candidates {
  // Each build to publish on the `pre` channel, oldest first. Thus the newest
  // build of a major pushes `:<major>-pre` last.
  candidates: string[];
  // New builds that have no watch branch. Each one gets a relay run.
  added: string[];
  // New builds that already have a watch branch.
  skipped: string[];
  // The builds that the new pull requests add: each new build of a major that
  // has a fresh build, skipped or not. Thus the newest pull request of a major
  // holds every pending build of that major.
  pull: string[];
  // The newest build of a major that has a new felddy base.
  rebased: string[];
}

export const watchBranch = (build: string): string => `watch/foundry-${build}`;

// A new build is skipped when a watch branch exists for it or for a newer build
// of its major. That branch holds the build in its versions.json, thus the
// build is already a candidate. A major with a new build, or with a watch
// branch for a build that main does not list yet, gets no base check, so that
// its `:<major>-pre` stays on the newer build. The base check of the newest
// supported build compares the felddy digest with the label on `:<build>` and
// on `:<build>-pre`. Only a label that differs starts a rebuild. Thus a
// candidate that failed or waits for the approval is not built again each day.
export async function findCandidates(v: VersionsFile, added: string[], branches: string[], look: ImageLookup): Promise<Candidates> {
  const branchBuilds = branches.map(b => b.replace(/^(refs\/heads\/)?watch\/foundry-/, '')).filter(b => BUILD_RE.test(b));
  const hasBranch = (build: string): boolean =>
    branchBuilds.some(b => majorOf(b) === majorOf(build) && cmpVersion(b, build) >= 0);

  const fresh = added.filter(b => !hasBranch(b));
  const skipped = added.filter(b => hasBranch(b));
  const majorsWithNew = new Set(added.map(majorOf));
  const majorsWithFresh = new Set(fresh.map(majorOf));

  const rebased: string[] = [];
  for (const major of supportedMajors(v)) {
    if (majorsWithNew.has(major)) continue;
    const build = newestOf(major, v);
    if (!build || branchBuilds.some(b => majorOf(b) === major && cmpVersion(b, build) > 0)) continue;
    const base = await look.felddyDigest(build);
    if (!DIGEST_RE.test(base)) throw new VersionsError(`${FELDDY_IMAGE}:${build} gave no digest: ${base}`);
    const labels = [await look.baseLabel(build), await look.baseLabel(`${build}-pre`)];
    // Images before 0.6.0 carry no label: their base is unknown, not stale.
    if (labels.includes(base) || labels.every(l => l === null)) continue;
    rebased.push(build);
  }

  return {
    candidates: [...fresh, ...rebased].sort(cmpVersion),
    added: [...fresh].sort(cmpVersion),
    skipped: [...skipped].sort(cmpVersion),
    pull: added.filter(b => majorsWithFresh.has(majorOf(b))).sort(cmpVersion),
    rebased: rebased.sort(cmpVersion),
  };
}

function imagetools(ref: string, format: string): Promise<{ ok: true; out: string } | { ok: false; err: string }> {
  return new Promise(resolve => {
    execFile('docker', ['buildx', 'imagetools', 'inspect', ref, '--format', format], { maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      resolve(err ? { ok: false, err: (stderr || err.message).trim() } : { ok: true, out: stdout.trim() });
    });
  });
}

// One platform config holds the labels. A multi-arch image gives one config for
// each platform, and each one has the same labels.
export function labelFromImageJson(json: string): string | null {
  const image = JSON.parse(json) as Record<string, unknown>;
  const configs = 'config' in image ? [image] : Object.values(image);
  for (const c of configs) {
    const label = (c as { config?: { Labels?: Record<string, string> } })?.config?.Labels?.[BASE_DIGEST_LABEL];
    if (label) return label;
  }
  return null;
}

const dockerLookup: ImageLookup = {
  async felddyDigest(build) {
    const r = await imagetools(`${FELDDY_IMAGE}:${build}`, '{{.Manifest.Digest}}');
    if (!r.ok) throw new VersionsError(`cannot read ${FELDDY_IMAGE}:${build}: ${r.err}`);
    return r.out;
  },
  // Only "not found" means that the tag does not exist. Any other error stops
  // the run, so that a registry error cannot start a rebuild.
  async baseLabel(tag) {
    const r = await imagetools(`${LITE_IMAGE}:${tag}`, '{{json .Image}}');
    if (!r.ok) {
      if (/not found/i.test(r.err)) return null;
      throw new VersionsError(`cannot read ${LITE_IMAGE}:${tag}: ${r.err}`);
    }
    return labelFromImageJson(r.out);
  },
};

// `candidates --added=<builds> --branches=<branches>`, both space-separated.
function candidateArgs(args: string[]): { added: string[]; branches: string[] } {
  let added: string[] = [], branches: string[] = [];
  const list = (s: string): string[] => s.split(/\s+/).filter(Boolean);
  for (const a of args) {
    if (a.startsWith('--added=')) added = list(a.slice('--added='.length));
    else if (a.startsWith('--branches=')) branches = list(a.slice('--branches='.length));
    else throw new VersionsError(`unknown argument '${a}'`);
  }
  for (const b of added) if (!BUILD_RE.test(b)) throw new VersionsError(`'${b}' is not a <major>.<build> version`);
  return { added, branches };
}

// One entry per line, as the file is written by hand — a machine write must not
// reformat what a person reads in the pull request.
const oneLine = (value: unknown): string => JSON.stringify(value, null, 1).replace(/\n\s*/g, ' ');

export function serialize(v: VersionsFile): string {
  const comment = v.$comment ? `  "$comment": ${JSON.stringify(v.$comment)},\n` : '';
  const majors = Object.entries(v.majors).map(([major, m]) => `    "${major}": ${oneLine(m)}`).join(',\n');
  const builds = v.builds.map(b => `    ${oneLine(b)}`).join(',\n');
  return `{\n${comment}  "policy": ${oneLine(v.policy)},\n  "majors": {\n${majors}\n  },\n  "builds": [\n${builds}\n  ]\n}\n`;
}

// ── The published-tag table in README.md ──────────────────────────────────────

const BEGIN = '<!-- versions:begin -->';
const END = '<!-- versions:end -->';

export function markdownTable(v: VersionsFile = loadVersions()): string {
  const latest = latestBuild(v);
  const rows = ['| Tags | Foundry build | Node |', '|---|---|---|'];
  for (const build of supportedBuilds(v)) {
    const major = majorOf(build);
    const tags = [`\`${build}\``];
    if (build === newestBuildOf(major, v)) tags.unshift(`\`${major}\``);
    if (build === latest) tags.unshift('`latest`');
    rows.push(`| ${tags.join(', ')} | ${build} | ${v.majors[major].node} |`);
  }
  return rows.join('\n');
}

export function writeReadmeTable(file: string = README_PATH, v: VersionsFile = loadVersions()): boolean {
  const md = readFileSync(file, 'utf8');
  const from = md.indexOf(BEGIN), to = md.indexOf(END);
  if (from < 0 || to < from) throw new VersionsError(`${file} has no ${BEGIN} … ${END} block`);
  const next = `${md.slice(0, from + BEGIN.length)}\n${markdownTable(v)}\n${md.slice(to)}`;
  if (next === md) return false;
  writeFileSync(file, next);
  return true;
}

// ── CLI ───────────────────────────────────────────────────────────────────────

async function fetchUpstream(): Promise<UpstreamTag[]> {
  const res = await fetch(TAGS_URL);
  if (!res.ok) throw new VersionsError(`Docker Hub returned HTTP ${res.status} for the felddy tag list`);
  const body = await res.json() as { results?: { name?: string }[] };
  if (!Array.isArray(body.results)) throw new VersionsError('the felddy tag list has no results array');
  return body.results
    .filter(t => typeof t.name === 'string' && BUILD_RE.test(t.name))
    .map(t => ({ build: t.name as string }));
}

function merge(tags: UpstreamTag[]): void {
  const { next, added, retired } = applyUpstream(loadVersions(), tags);
  if (added.length) writeFileSync(VERSIONS_PATH, serialize(next));
  // `key=value` lines, so a workflow can append them straight to $GITHUB_OUTPUT.
  console.log(`added=${added.join(' ')}`);
  console.log(`retired=${retired.join(' ')}`);
}

async function update(): Promise<void> { merge(await fetchUpstream()); }

// The same merge for named builds. The watch adds the new builds of one major
// on each pull request branch.
function add(builds: string[]): void {
  for (const b of builds) if (!BUILD_RE.test(b)) throw new VersionsError(`'${b}' is not a <major>.<build> version`);
  merge(builds.map(build => ({ build })));
}

async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'builds': console.log(JSON.stringify(supportedBuilds())); return;
    case 'matrix': {
      const { names, channel, rel } = matrixArgs(rest);
      console.log(JSON.stringify(buildMatrix(names, loadVersions(), channel, rel)));
      return;
    }
    case 'newest': console.log(newestBuildOf(rest[0] ?? '')); return;
    case 'latest': console.log(latestBuild()); return;
    case 'table': console.log(markdownTable()); return;
    case 'readme': writeReadmeTable(); return;
    case 'update': return update();
    case 'add': add(rest); return;
    case 'candidates': {
      const { added, branches } = candidateArgs(rest);
      const c = await findCandidates(loadVersions(), added, branches, dockerLookup);
      console.log(`candidates=${JSON.stringify(c.candidates)}`);
      console.log(`added=${c.added.join(' ')}`);
      console.log(`skipped=${c.skipped.join(' ')}`);
      console.log(`pull=${c.pull.join(' ')}`);
      console.log(`rebased=${c.rebased.join(' ')}`);
      return;
    }
    default: throw new VersionsError(`unknown command '${cmd ?? ''}' — one of builds, matrix, newest, latest, table, readme, update, add, candidates`);
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(err => { console.error(`[versions] ${msg(err)}`); process.exit(1); });
}
