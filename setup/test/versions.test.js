// The supported-build contract: the comparator, the accessors, the publish
// matrix, the upstream merge, the watch candidates, and the README table
// generated from versions.json.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, readFile, rm } = require('node:fs/promises');
const { join } = require('node:path');
const os = require('node:os');
const v = require('../dist/versions.js');

const ROOT = join(__dirname, '..', '..');

// The state of the contract the day before 14.367 shipped.
const fixture = () => ({
  policy: { keepNewestPerMajor: 3 },
  majors: {
    '14': { supported: true, node: 24 },
    '13': { supported: true, node: 22 },
    '11': { supported: false, node: 18 },
  },
  builds: [
    { build: '14.366', supported: true, seen: '2026-08-18' },
    { build: '14.365', supported: true, seen: '2026-07-18' },
    { build: '14.364', supported: true, seen: '2026-06-18' },
    { build: '13.351', supported: true, seen: '2025-11-15' },
    { build: '11.315', supported: false, seen: '2024-01-05' },
  ],
});

test('cmpVersion and majorOf compare a <major>.<build> pair numerically', () => {
  assert.equal(v.cmpVersion('14.9', '14.10'), -1);   // not a string compare
  assert.equal(v.cmpVersion('14.367', '14.367'), 0);
  assert.equal(v.cmpVersion('14.365', '13.351'), 1);
  assert.equal(v.majorOf('14.367'), '14');
  assert.equal(v.majorOf('13'), '13');
});

test('supportedBuilds is newest first and drops unsupported builds', () => {
  assert.deepEqual(v.supportedBuilds(fixture()), ['14.366', '14.365', '14.364', '13.351']);
});

test('newestBuildOf / latestBuild, and a named error for a major that is not listed', () => {
  const f = fixture();
  assert.equal(v.newestBuildOf('14', f), '14.366');
  assert.equal(v.latestBuild(f), '14.366');
  assert.throws(() => v.newestBuildOf('11', f), { name: 'VersionsError', message: /Foundry 11 has no supported build/ });
  assert.throws(() => v.newestBuildOf('12', f), { name: 'VersionsError', message: /Foundry 12 is not in versions.json/ });
});

test('the floating tags follow the newest supported build', () => {
  const f = fixture();
  f.builds[0].supported = false; // 14.366 turned off by hand
  assert.equal(v.newestBuildOf('14', f), '14.365');
  assert.equal(v.latestBuild(f), '14.365');
  assert.deepEqual(v.buildMatrix(undefined, f).map(r => [r.build, r.tags]), [
    ['14.365', ['14.365', '14', 'latest']],
    ['14.364', ['14.364']],
    ['13.351', ['13.351', '13']],
  ]);
  assert.deepEqual(v.buildMatrix(['14.366'], f, 'pre')[0].tags, ['14.366-pre', '14-pre']);
  assert.deepEqual(v.buildMatrix(['14.366'], f).map(r => r.tags), [['14.366']]);
  // A major with no supported build gives :latest to the next major.
  for (const b of f.builds) if (b.build.startsWith('14.')) b.supported = false;
  assert.equal(v.latestBuild(f), '13.351');
  assert.deepEqual(v.buildMatrix(undefined, f, 'tag', '0.6.0').map(r => [r.build, r.tags]), [
    ['13.351', ['13.351-pre', '13-pre', '13.351-0.6.0', '13-0.6.0']],
  ]);
  assert.deepEqual(v.buildMatrix(['14.367'], f, 'pre')[0].tags, ['14.367-pre', '14-pre']);
  assert.match(v.markdownTable(f), /^\| `latest`, `13`, `13.351` \|/m);
});

test('buildMatrix carries the floating-tag rules', () => {
  const f = fixture();
  const tags = v.buildMatrix(undefined, f).map(r => [r.build, r.tags]);
  assert.deepEqual(tags, [
    ['14.366', ['14.366', '14', 'latest']],
    ['14.365', ['14.365']],
    ['14.364', ['14.364']],
    ['13.351', ['13.351', '13']],
  ]);
  assert.deepEqual(v.buildMatrix(undefined, f)[0], {
    build: '14.366', major: '14', node: 24, majorTag: true, latest: true,
    tags: ['14.366', '14', 'latest'], buildTagIfNew: false, pre: false,
  });
  // A named build that versions.json does not list yet gets its own tag only.
  assert.deepEqual(v.buildMatrix(['14.367'], f).map(r => r.tags), [['14.367']]);
  assert.throws(() => v.buildMatrix(['15.1'], f), { name: 'VersionsError', message: /has no entry in majors/ });
});

test('a manual release run on a release tag adds the release-suffixed tags', () => {
  const rows = v.buildMatrix(['14.366', '14.365'], fixture(), 'release', '0.6.0');
  assert.deepEqual(rows.map(r => r.tags), [
    ['14.366', '14', 'latest', '14.366-0.6.0', '14-0.6.0'],
    ['14.365', '14.365-0.6.0'],
  ]);
});

test('channel pre pushes only -pre tags, and :<build> only when the tag is new', () => {
  const f = fixture();
  const expected = {
    '14.367': ['14.367-pre', '14-pre'],
    '14.366': ['14.366-pre', '14-pre'],
    '14.365': ['14.365-pre'],
    '14.364': ['14.364-pre'],
  };
  for (const [build, tags] of Object.entries(expected)) {
    const [row] = v.buildMatrix([build], f, 'pre');
    assert.deepEqual(row.tags, tags);
    assert.equal(row.buildTagIfNew, true);
    assert.equal(row.pre, true);
  }
  // A rebuild of an older build keeps :<major>-pre on the newest build.
  const later = fixture();
  later.builds.unshift({ build: '14.367', supported: true, seen: '2026-09-18' });
  assert.deepEqual(v.buildMatrix(['14.366'], later, 'pre')[0].tags, ['14.366-pre']);
  assert.deepEqual(v.buildMatrix(['14.367'], later, 'pre')[0].tags, ['14.367-pre', '14-pre']);
  assert.throws(() => v.buildMatrix([], f, 'pre'), { name: 'VersionsError', message: /exactly one build/ });
  assert.throws(() => v.buildMatrix(['14.366', '13.351'], f, 'pre'), { name: 'VersionsError', message: /exactly one build/ });
});

test('a release-tag push moves no tag that users run', () => {
  const rows = v.buildMatrix(undefined, fixture(), 'tag', '0.6.0');
  assert.deepEqual(rows.map(r => [r.build, r.tags, r.pre]), [
    ['14.366', ['14.366-pre', '14-pre', '14.366-0.6.0', '14-0.6.0'], true],
    ['14.365', ['14.365-0.6.0'], false],
    ['14.364', ['14.364-0.6.0'], false],
    ['13.351', ['13.351-pre', '13-pre', '13.351-0.6.0', '13-0.6.0'], true],
  ]);
  for (const row of rows) {
    assert.equal(row.buildTagIfNew, false);
    for (const tag of row.tags) assert.ok(tag.includes('-'), `${row.build} pushes the floating or exact tag ${tag}`);
  }
});

test('buildMatrix refuses a bad release version and a release tag without one', () => {
  const f = fixture();
  assert.throws(() => v.buildMatrix(undefined, f, 'tag', ''), { name: 'VersionsError', message: /needs a release version/ });
  assert.throws(() => v.buildMatrix(undefined, f, 'tag', 'v0.6.0'), { name: 'VersionsError', message: /not an <x>.<y>.<z> version/ });
  assert.throws(() => v.buildMatrix(undefined, f, 'release', '0.6'), { name: 'VersionsError', message: /not an <x>.<y>.<z> version/ });
});

test('the matrix CLI reads the channel and the release, and refuses an unknown option', () => {
  const { execFileSync } = require('node:child_process');
  const cli = join(__dirname, '..', 'dist', 'versions.js');
  const real = v.loadVersions();
  const out = JSON.parse(execFileSync('node', [cli, 'matrix', '--channel=tag', '--release=0.6.0'], { encoding: 'utf8' }));
  assert.deepEqual(out, v.buildMatrix(undefined, real, 'tag', '0.6.0'));
  const build = v.supportedBuilds(real)[0];
  const pre = JSON.parse(execFileSync('node', [cli, 'matrix', '--channel=pre', build], { encoding: 'utf8' }));
  assert.deepEqual(pre[0].tags, [`${build}-pre`, `${v.majorOf(build)}-pre`]);
  assert.throws(() => execFileSync('node', [cli, 'matrix', '--channel=nightly'], { stdio: 'pipe' }), /unknown channel 'nightly'/);
  assert.throws(() => execFileSync('node', [cli, 'matrix', '--chanel=pre'], { stdio: 'pipe' }), /unknown option '--chanel=pre'/);
});

const FELDDY_A = `sha256:${'a'.repeat(64)}`;
const FELDDY_B = `sha256:${'b'.repeat(64)}`;

// felddy digests by build, and base labels by lite tag. A tag that is not in
// `labels` does not exist.
const fakeLookup = (felddy, labels) => {
  const asked = [];
  return {
    asked,
    async felddyDigest(build) { asked.push(`felddy:${build}`); return felddy[build]; },
    async baseLabel(tag) { asked.push(tag); return labels[tag] ?? null; },
  };
};

test('candidates: a new build from the tag list, and no rebuild where a label has the felddy digest', async () => {
  const { next, added } = v.applyUpstream(fixture(), [{ build: '14.367' }, { build: '14.366' }, { build: '13.351' }]);
  assert.deepEqual(added, ['14.367']);
  const look = fakeLookup({ '13.351': FELDDY_A }, { '13.351': FELDDY_A });
  const c = await v.findCandidates(next, added, [], look);
  assert.deepEqual(c, { candidates: ['14.367'], added: ['14.367'], skipped: [], pull: ['14.367'], rebased: [] });
  // A major with a new build gets no base check.
  assert.ok(!look.asked.some(a => a.startsWith('felddy:14')));
});

test('candidates: the newest build of a major is rebuilt when the felddy digest differs from both labels', async () => {
  const f = fixture();
  const look = fakeLookup({ '14.366': FELDDY_B, '13.351': FELDDY_B }, { '14.366': FELDDY_A, '14.366-pre': FELDDY_A, '13.351': FELDDY_A });
  const c = await v.findCandidates(f, [], [], look);
  assert.deepEqual(c.candidates, ['13.351', '14.366']);
  assert.deepEqual(c.rebased, ['13.351', '14.366']);
  // Only the newest build of each supported major. Major 11 is not supported.
  assert.deepEqual(look.asked.filter(a => a.startsWith('felddy:')), ['felddy:14.366', 'felddy:13.351']);
});

test('candidates: a -pre tag that already has the felddy digest stops a daily rebuild', async () => {
  const look = fakeLookup({ '14.366': FELDDY_B, '13.351': FELDDY_A }, { '14.366': FELDDY_A, '14.366-pre': FELDDY_B, '13.351': FELDDY_A });
  const c = await v.findCandidates(fixture(), [], [], look);
  assert.deepEqual(c.candidates, []);
});

test('candidates: a build with no label on :<build> and :<build>-pre is not rebuilt', async () => {
  // Images before 0.6.0 carry no label. 13.351 has no tag at all.
  const look = fakeLookup({ '14.366': FELDDY_A, '13.351': FELDDY_A }, { '14.366': null });
  const c = await v.findCandidates(fixture(), [], [], look);
  assert.deepEqual(c.rebased, []);
});

test('candidates: one label that differs from the felddy digest counts as a new base', async () => {
  const look = fakeLookup({ '14.366': FELDDY_B, '13.351': FELDDY_B }, { '14.366-pre': FELDDY_A, '13.351': FELDDY_A });
  const c = await v.findCandidates(fixture(), [], [], look);
  assert.deepEqual(c.rebased, ['13.351', '14.366']);
});

test('candidates: the base check reads the newest supported build, and skips a major with none', async () => {
  const f = fixture();
  f.builds[0].supported = false; // 14.366
  f.majors['12'] = { supported: true, node: 18 };
  f.builds.push({ build: '12.343', supported: false, seen: '2025-05-12' });
  const look = fakeLookup({ '14.365': FELDDY_B, '13.351': FELDDY_A }, { '14.365': FELDDY_A, '13.351': FELDDY_A });
  const c = await v.findCandidates(f, [], [], look);
  assert.deepEqual(c.rebased, ['14.365']);
  assert.deepEqual(look.asked.filter(a => a.startsWith('felddy:')), ['felddy:14.365', 'felddy:13.351']);
});

test('candidates: a new build with a watch branch is skipped, also when the branch is for a newer build of its major', async () => {
  const { next, added } = v.applyUpstream(fixture(), [{ build: '14.368' }, { build: '14.367' }, { build: '13.352' }]);
  assert.deepEqual(added, ['13.352', '14.367', '14.368']);
  const look = fakeLookup({}, {});
  const c = await v.findCandidates(next, added, ['refs/heads/watch/foundry-14.368', 'refs/heads/watch/foundry-12.400', 'refs/heads/main'], look);
  assert.deepEqual(c, { candidates: ['13.352'], added: ['13.352'], skipped: ['14.367', '14.368'], pull: ['13.352'], rebased: [] });
  // A skipped build still holds its major, so that :14-pre is not moved by a base rebuild.
  assert.ok(!look.asked.some(a => a.startsWith('felddy:14')));
});

test('candidates: a build that waits on an older watch branch goes into the pull request of the next build of its major', async () => {
  // Day 1 made watch/foundry-14.368. On day 2 felddy has 14.369, and 14.368 is still not merged.
  const { next, added } = v.applyUpstream(fixture(), [{ build: '14.369' }, { build: '14.368' }]);
  assert.deepEqual(added, ['14.368', '14.369']);
  const c = await v.findCandidates(next, added, ['refs/heads/watch/foundry-14.368'], fakeLookup({ '13.351': FELDDY_A }, { '13.351': FELDDY_A }));
  assert.deepEqual(c, { candidates: ['14.369'], added: ['14.369'], skipped: ['14.368'], pull: ['14.368', '14.369'], rebased: [] });
});

test('candidates: a watch branch for a build that main does not list stops the base check of its major', async () => {
  // watch/foundry-14.368 waits for the approval, and felddy rebased 14.366.
  const look = fakeLookup({ '14.366': FELDDY_B, '13.351': FELDDY_A }, { '14.366': FELDDY_A, '13.351': FELDDY_A });
  const c = await v.findCandidates(fixture(), [], ['refs/heads/watch/foundry-14.368'], look);
  assert.deepEqual(c, { candidates: [], added: [], skipped: [], pull: [], rebased: [] });
  assert.ok(!look.asked.some(a => a.startsWith('felddy:14')));
});

test('candidates: the order is oldest first, so the newest build of a major pushes :<major>-pre last', async () => {
  const { next, added } = v.applyUpstream(fixture(), [{ build: '14.368' }, { build: '14.367' }]);
  const look = fakeLookup({ '13.351': FELDDY_B }, { '13.351': FELDDY_A });
  const c = await v.findCandidates(next, added, [], look);
  assert.deepEqual(c.candidates, ['13.351', '14.367', '14.368']);
});

test('candidates: a felddy answer that is not a digest stops the run', async () => {
  const look = fakeLookup({ '14.366': 'oops', '13.351': FELDDY_A }, {});
  await assert.rejects(v.findCandidates(fixture(), [], [], look), { name: 'VersionsError', message: /felddy\/foundryvtt:14.366 gave no digest/ });
});

test('labelFromImageJson reads the base label of a single and of a multi-arch image', () => {
  const cfg = labels => ({ architecture: 'amd64', config: { Labels: labels } });
  const label = { [v.BASE_DIGEST_LABEL]: FELDDY_A };
  assert.equal(v.labelFromImageJson(JSON.stringify(cfg(label))), FELDDY_A);
  assert.equal(v.labelFromImageJson(JSON.stringify({ 'linux/amd64': cfg(label), 'linux/arm64': cfg(label) })), FELDDY_A);
  assert.equal(v.labelFromImageJson(JSON.stringify({ 'linux/amd64': cfg({ other: 'x' }) })), null);
  assert.equal(v.labelFromImageJson(JSON.stringify(cfg(undefined))), null);
});

test('the candidates and add CLI refuse a bad build before they read a registry or write a file', () => {
  const { execFileSync } = require('node:child_process');
  const cli = join(__dirname, '..', 'dist', 'versions.js');
  assert.throws(() => execFileSync('node', [cli, 'candidates', '--add=14.368'], { stdio: 'pipe' }), /unknown argument '--add=14.368'/);
  assert.throws(() => execFileSync('node', [cli, 'candidates', '--added=14.368 latest'], { stdio: 'pipe' }), /'latest' is not a <major>.<build> version/);
  assert.throws(() => execFileSync('node', [cli, 'add', 'latest'], { stdio: 'pipe' }), /'latest' is not a <major>.<build> version/);
  // A build that is already listed adds nothing, thus the file is not written.
  const known = v.supportedBuilds()[0];
  assert.equal(execFileSync('node', [cli, 'add', known], { encoding: 'utf8' }), 'added=\nretired=\n');
});

test('applyUpstream adds a new build, retires the one that falls out, and deletes nothing', () => {
  const before = fixture();
  const { next, added, retired } = v.applyUpstream(before, [
    { build: '14.367' },
    { build: '14.366' }, // already listed
    { build: '14.358' }, // older than the newest listed 14 — not news
    { build: '11.316' }, // unsupported major
  ], '2026-08-19');
  assert.deepEqual(added, ['14.367']);
  assert.deepEqual(retired, ['14.364']);
  assert.deepEqual(v.supportedBuilds(next), ['14.367', '14.366', '14.365', '13.351']);
  assert.deepEqual(next.builds.map(b => b.build), ['14.367', '14.366', '14.365', '14.364', '13.351', '11.315']);
  assert.equal(next.builds.find(b => b.build === '14.367').seen, '2026-08-19');
  assert.equal(next.builds.find(b => b.build === '14.366').seen, '2026-08-18'); // keeps its date
  assert.equal(next.builds.find(b => b.build === '11.315').supported, false); // untouched
});

test('applyUpstream does not add a new build that falls outside the window', () => {
  const { next, added, retired } = v.applyUpstream(fixture(), ['14.367', '14.368', '14.369', '14.370'].map(build => ({ build })));
  assert.deepEqual(added, ['14.368', '14.369', '14.370']);
  assert.deepEqual(retired, ['14.364', '14.365', '14.366']);
  assert.ok(!next.builds.some(b => b.build === '14.367'));
  assert.deepEqual(v.supportedBuilds(next), ['14.370', '14.369', '14.368', '13.351']);
});

test('applyUpstream never turns a build back on, and counts only supported builds in the window', () => {
  const before = fixture();
  before.builds.find(b => b.build === '14.365').supported = false; // turned off by hand
  before.builds.push({ build: '14.363', supported: false, seen: '2026-05-18' }); // retired earlier
  const { next, added, retired } = v.applyUpstream(before, [{ build: '14.367' }]);
  assert.deepEqual(added, ['14.367']);
  assert.deepEqual(retired, []);
  assert.deepEqual(v.supportedBuilds(next), ['14.367', '14.366', '14.364', '13.351']);
  assert.equal(before.builds.find(b => b.build === '14.364').supported, true); // the input is not changed
  const later = v.applyUpstream(next, [{ build: '14.368' }]);
  assert.deepEqual(later.retired, ['14.364']);
  assert.deepEqual(v.supportedBuilds(later.next), ['14.368', '14.367', '14.366', '13.351']);
});

test('applyUpstream dates a new build with the UTC day of the run', () => {
  const today = new Date().toISOString().slice(0, 10);
  const { next } = v.applyUpstream(fixture(), [{ build: '14.367' }]);
  assert.equal(next.builds.find(b => b.build === '14.367').seen, today);
});

test('a build without a seen date fails the load with a named error', async () => {
  const dir = await mkdtemp(join(os.tmpdir(), 'qsl-versions-'));
  const file = join(dir, 'versions.json');
  const bad = fixture();
  delete bad.builds[0].seen;
  await writeFile(file, JSON.stringify(bad));
  assert.throws(() => v.loadVersions(file), { name: 'VersionsError', message: /builds\['14.366'\]\.seen must be a YYYY-MM-DD date/ });
  await rm(dir, { recursive: true, force: true });
});

test('versions.json round-trips through serialize, so a machine write does not reformat it', async () => {
  const file = join(ROOT, 'versions.json');
  assert.equal(await readFile(file, 'utf8'), v.serialize(v.loadVersions(file)));
});

test('the repository versions.json loads and every supported build has a supported major', () => {
  const real = v.loadVersions();
  assert.ok(v.supportedBuilds(real).length > 0);
  for (const build of v.supportedBuilds(real)) {
    assert.equal(real.majors[v.majorOf(build)].supported, true, `${build} belongs to an unsupported major`);
  }
  assert.equal(v.majorOf(v.latestBuild(real)), v.supportedMajors(real)[0]);
});

test('a build whose major is not listed fails the load with a named error', async () => {
  const dir = await mkdtemp(join(os.tmpdir(), 'qsl-versions-'));
  const file = join(dir, 'versions.json');
  const bad = fixture();
  bad.builds.push({ build: '15.400', supported: true, seen: '2027-01-01' });
  await writeFile(file, JSON.stringify(bad));
  assert.throws(() => v.loadVersions(file), { name: 'VersionsError', message: /build '15.400' has no entry in majors/ });
  await rm(dir, { recursive: true, force: true });
});

test('the published-tag table in README.md matches versions.json', async () => {
  const md = await readFile(join(ROOT, 'README.md'), 'utf8');
  assert.ok(md.includes(v.markdownTable()), 'run `node setup/dist/versions.js readme` to refresh the table');
});
