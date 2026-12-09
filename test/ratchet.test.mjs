import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import reportSchema from '../schemas/ratchet-report.schema.json' with { type: 'json' };
import { validateShape } from '../src/policy.mjs';
import { fingerprint, validateBaseline } from '../src/ratchet/baseline.mjs';
import { compareRatchet } from '../src/ratchet/compare.mjs';
import { sha256 } from '../src/policy.mjs';
import { baselineFromBudget, findingsFromMeasurement } from '../src/ratchet/static-budget.mjs';

const cliPath = fileURLToPath(new URL('../cli/vstack.mjs', import.meta.url));
const staticBudget = JSON.parse(readFileSync(new URL('./fixtures/ratchet/static-budget.json', import.meta.url), 'utf8'));

/** A throwaway Git repository plus a sibling directory for external inputs. */
function repo(t) {
  const root = mkdtempSync(join(tmpdir(), 'vstack-ratchet-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo'), outside = join(root, 'outside');
  mkdirSync(cwd);
  mkdirSync(outside);
  const git = (args, env = {}) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }).trim();
  git(['init', '-qb', 'main']);
  for (const [k, v] of [['user.name', 'Fixture'], ['user.email', 'fixture@example.invalid'], ['core.autocrlf', 'false'], ['commit.gpgSign', 'false']]) git(['config', k, v]);
  const write = files => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
    }
  };
  const commit = (message = 'commit', date = '2026-12-01T00:00:00Z') => {
    git(['add', '-A']);
    git(['commit', '-qm', message, '--allow-empty'], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
    return git(['rev-parse', 'HEAD']);
  };
  const checkout = rev => git(['checkout', '-q', rev]);
  let n = 0;
  const file = value => {
    const path = join(outside, `input-${n++}.json`);
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
    return path;
  };
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { /* not JSON */ }
    return { code: r.status, out: r.stdout, json };
  };
  const ratchet = (base, candidate, findings, ...extra) =>
    cli('ratchet', '--workspace', cwd, '--base', base, '--candidate', candidate, '--ratchet', 'deps', '--findings', file(findings), ...extra);
  return { cwd, git, write, commit, checkout, file, cli, ratchet };
}

const scanner = { name: 'edge-scan', version: '1.0.0' };
const configSha256 = 'c'.repeat(64);
const rules = [{ id: 'unsafe-edge', version: 1, ratchetable: true }, { id: 'secret', version: 1, ratchetable: false }];
const edge = (path, identity, count = 1, severity = 'medium') => ({ rule: 'unsafe-edge', path, identity, severity, count });
const legacy = [edge('src/a.js', 'a->db'), edge('src/a.js', 'a->fs'), edge('src/b.js', 'b->db'), edge('src/c.js', 'c->net', 3), edge('src/d.js', 'd->db'), edge('src/e.js', 'e->db')];
const baseline = (extra = {}) => ({ schemaVersion: 1, id: 'deps', version: 1, scanner, configSha256, rules,
  protectedInputs: ['tools/scan/**'], exceptions: [], findings: legacy, ...extra });
const findings = (revision, list, extra = {}) => ({ schemaVersion: 1, ratchet: 'deps', revision, scanner, configSha256,
  rules: rules.map(({ id, version }) => ({ id, version })), findings: list, ...extra });
const fp = (path, identity, rule = 'unsafe-edge') => fingerprint({ rule, ruleVersion: 1, path, identity });

function legacyRepo(t, extra) {
  const r = repo(t);
  r.write({ '.vstack/ratchets/deps.json': baseline(extra), 'tools/scan/config.json': '{}',
    ...Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map(x => [`src/${x}.js`, `// module ${x}\n${'x'.repeat(200)}\n`])) });
  const base = r.commit('baseline');
  r.write({ 'src/f.js': '// new\n' });
  const candidate = r.commit('candidate');
  return { r, base, candidate };
}

test('VS-T05: removals pass, a new violation fails despite a falling count, severity increases fail', t => {
  const { r, base, candidate } = legacyRepo(t);
  const unchanged = r.ratchet(base, candidate, findings(candidate, legacy), '--evaluated-at', '2026-12-01');
  assert.equal(unchanged.code, 0, unchanged.out);
  assert.deepEqual(validateShape(unchanged.json, reportSchema, 'ratchet-report', { legacyVersion: false }), []);
  assert.equal(unchanged.json.summary.unchanged, 6);
  assert.deepEqual(unchanged.json.binding, { base, candidate, evaluatedAt: '2026-12-01T00:00:00.000Z', clock: 'supplied' });
  const wall = r.ratchet(base, candidate, findings(candidate, legacy)).json.binding;
  assert.equal(wall.clock, 'wall');
  assert.ok(Date.parse(wall.evaluatedAt) >= Date.now() - 600000, 'the default clock is the current time');
  assert.match(unchanged.json.baseline.sha256, /^[0-9a-f]{64}$/);

  const removed = r.ratchet(base, candidate, findings(candidate, legacy.slice(2)));
  assert.equal(removed.code, 0);
  assert.equal(removed.json.outcome, 'PASS');
  assert.equal(removed.json.summary.removed, 2);

  const traded = r.ratchet(base, candidate, findings(candidate, [...legacy.slice(2), edge('src/f.js', 'f->db')]));
  assert.equal(traded.code, 1, 'five findings instead of six still fails: one is new');
  assert.equal(traded.json.outcome, 'FAIL');
  assert.deepEqual(traded.json.findings.filter(f => f.outcome === 'new').map(f => [f.path, f.identity, f.fingerprint]), [['src/f.js', 'f->db', fp('src/f.js', 'f->db')]]);
  assert.ok(traded.json.reasons.some(x => x.code === 'NEW_VIOLATION'));

  const reduced = r.ratchet(base, candidate, findings(candidate, [...legacy.slice(0, 3), edge('src/c.js', 'c->net', 2), ...legacy.slice(4)]));
  assert.equal(reduced.code, 0);
  assert.equal(reduced.json.summary.reduced, 1);
  const grown = r.ratchet(base, candidate, findings(candidate, [...legacy.slice(0, 3), edge('src/c.js', 'c->net', 4), ...legacy.slice(4)]));
  assert.equal(grown.code, 1);
  assert.equal(grown.json.summary.worsened, 1);
  const severe = r.ratchet(base, candidate, findings(candidate, [edge('src/a.js', 'a->db', 1, 'high'), ...legacy.slice(1)]));
  assert.equal(severe.code, 1);
  assert.deepEqual(severe.json.findings.find(f => f.outcome === 'worsened').candidate, { count: 1, severity: 'high' });
  // Repeated identities fold into one count, so splitting a finding cannot hide growth.
  const split = r.ratchet(base, candidate, findings(candidate, [...legacy, edge('src/a.js', 'a->db')]));
  assert.equal(split.code, 1);
  assert.deepEqual(split.json.findings.find(f => f.outcome === 'worsened').candidate, { count: 2, severity: 'medium' });
});

test('VS-T05 and VS-T07: the candidate cannot edit the baseline or scanner inputs it is judged by', t => {
  const { r, base } = legacyRepo(t);
  const extra = edge('src/f.js', 'f->db');
  r.write({ '.vstack/ratchets/deps.json': baseline({ findings: [...legacy, extra] }) });
  const relaxed = r.commit('relax baseline');
  const out = r.ratchet(base, relaxed, findings(relaxed, [...legacy, extra]));
  assert.equal(out.code, 2);
  assert.equal(out.json.outcome, 'BLOCKED');
  assert.deepEqual(out.json.reasons.map(x => x.code), ['PROTECTED_INPUT_CHANGED']);

  r.checkout(base);
  r.write({ 'tools/scan/config.json': '{"ignore":["src/f.js"]}' });
  const scannerEdit = r.commit('weaken scanner');
  assert.deepEqual(r.ratchet(base, scannerEdit, findings(scannerEdit, legacy)).json.reasons.map(x => x.code), ['PROTECTED_INPUT_CHANGED']);
  r.write({ '.vstack/ratchets/other.json': '{}' });
  const sibling = r.commit('add ratchet');
  assert.equal(r.ratchet(base, sibling, findings(sibling, legacy)).code, 2, 'adding a baseline is a protected change too');
});

test('VS-T06: moves are detected only through renames; scanner, rule or config drift and missing evidence block', t => {
  const { r, base, candidate } = legacyRepo(t);
  r.git(['mv', 'src/a.js', 'src/moved.js']);
  const moved = r.commit('rename a');
  const atNewPath = legacy.map(f => f.path === 'src/a.js' ? { ...f, path: 'src/moved.js' } : f);
  const ok = r.ratchet(base, moved, findings(moved, atNewPath));
  assert.equal(ok.code, 0, ok.out);
  assert.deepEqual(ok.json.findings.filter(f => f.outcome === 'moved').map(f => [f.movedFrom, f.path]), [['src/a.js', 'src/moved.js'], ['src/a.js', 'src/moved.js']]);
  const movedAndGrown = r.ratchet(base, moved, findings(moved, atNewPath.map(f => f.identity === 'a->db' ? { ...f, count: 2 } : f)));
  assert.equal(movedAndGrown.code, 1);
  assert.equal(movedAndGrown.json.findings.find(f => f.outcome === 'worsened').movedFrom, 'src/a.js');
  // Same identity at an unrelated new path without a rename: new plus removed, never a silent transfer.
  const relabelled = legacy.map(f => f.path === 'src/a.js' ? { ...f, path: 'src/f.js' } : f);
  const noRename = r.ratchet(base, candidate, findings(candidate, relabelled));
  assert.equal(noRename.code, 1);
  assert.equal(noRename.json.summary.new, 2);
  assert.equal(noRename.json.summary.removed, 2);
  // A renamed file the scanner skipped is unaccounted for at its new path, not removed debt.
  const skippedRename = r.ratchet(base, moved, findings(moved, legacy.filter(f => f.path !== 'src/a.js'),
    { scanned: { paths: ['src/b.js', 'src/c.js', 'src/d.js', 'src/e.js', 'src/f.js'] } }));
  assert.equal(skippedRename.code, 2, skippedRename.out);
  assert.match(skippedRename.json.reasons[0].detail, /src\/moved\.js/);
  const readRename = r.ratchet(base, moved, findings(moved, legacy.filter(f => f.path !== 'src/a.js'),
    { scanned: { paths: ['src/b.js', 'src/c.js', 'src/d.js', 'src/e.js', 'src/f.js', 'src/moved.js'] } }));
  assert.equal(readRename.code, 0, 'read and clean at the new path: the debt really is gone');

  const blocked = (list, extra) => r.ratchet(base, candidate, findings(candidate, list, extra));
  const cases = [
    [blocked(legacy, { scanner: { name: 'edge-scan', version: '2.0.0' } }), 'SCANNER_CHANGED'],
    [blocked(legacy, { configSha256: 'd'.repeat(64) }), 'CONFIG_CHANGED'],
    [blocked(legacy, { rules: [{ id: 'unsafe-edge', version: 2 }, { id: 'secret', version: 1 }] }), 'RULE_VERSION_CHANGED'],
    [blocked([], { rules: [{ id: 'secret', version: 1 }] }), 'RULE_NOT_REPORTED'],
    [blocked(legacy, { rules: [...rules.map(({ id, version }) => ({ id, version })), { id: 'novel', version: 1 }] }), 'UNKNOWN_RULE'],
    [blocked(legacy, { revision: base }), 'REVISION_MISMATCH'],
    [blocked(legacy, { ratchet: 'other' }), 'RATCHET_MISMATCH'],
    [blocked(legacy, { findings: [{ rule: 'unsafe-edge', path: 'src/a.js' }] }), 'INVALID_RATCHET_FINDINGS'],
    [r.ratchet(base, candidate, findings(candidate, legacy), '--findings-sha256', 'e'.repeat(64)), 'FINDINGS_DIGEST_MISMATCH'],
    [r.ratchet(candidate, base, findings(base, legacy)), 'BASE_NOT_ANCESTOR'],
  ];
  for (const [out, code] of cases) {
    assert.equal(out.code, 2, `${code}: ${out.out}`);
    assert.equal(out.json.outcome, 'BLOCKED');
    assert.ok(out.json.reasons.some(x => x.code === code), `${code}: ${out.out}`);
    assert.deepEqual(out.json.findings, [], 'a blocked comparison clears nothing');
  }
  const empty = repo(t);
  empty.write({ 'x.txt': '1' });
  const b = empty.commit();
  empty.write({ 'x.txt': '2' });
  const c = empty.commit();
  assert.deepEqual(empty.ratchet(b, c, findings(c, legacy)).json.reasons.map(x => x.code), ['BASELINE_MISSING']);
  // Missing configuration evidence on both sides is not a match.
  const { configSha256: _drop, ...noConfig } = findings(candidate, legacy);
  assert.ok(r.ratchet(base, candidate, noConfig).json.reasons.some(x => x.code === 'INVALID_RATCHET_FINDINGS' && /configSha256: required/.test(x.detail)));
  const unconfigured = legacyRepo(t, { configSha256: undefined });
  assert.ok(unconfigured.r.ratchet(unconfigured.base, unconfigured.candidate, noConfig).json.reasons.some(x => x.code === 'INVALID_RATCHET_BASELINE'));
  empty.write({ 'inside.json': JSON.stringify(findings(c, legacy)) });
  assert.equal(empty.cli('ratchet', '--workspace', empty.cwd, '--base', b, '--candidate', c, '--ratchet', 'deps', '--findings', join(empty.cwd, 'inside.json')).code, 2);
});

test('VS-T07: gitlinks, case aliases, repository diff config and a subdirectory workspace cannot hide a protected change', t => {
  const { r, base } = legacyRepo(t);
  // A case alias of a protected input, recorded exactly as typed in the index.
  const options = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: r.cwd, input: '{"ignore":["**"]}', encoding: 'utf8' }).trim();
  r.git(['update-index', '--add', '--cacheinfo', `100644,${options},TOOLS/SCAN/options.json`]);
  r.git(['commit', '-qm', 'case alias']);
  const alias = r.git(['rev-parse', 'HEAD']);
  assert.deepEqual(r.ratchet(base, alias, findings(alias, legacy)).json.reasons.map(x => x.code), ['PROTECTED_INPUT_CHANGED']);

  // A scanner pinned as a gitlink, with local config that hides submodule and out-of-directory changes.
  r.checkout(base);
  const pin = sha => { r.git(['update-index', '--add', '--cacheinfo', `160000,${sha},tools/scan/engine`]); r.git(['commit', '-qm', `pin ${sha.slice(0, 7)}`]); return r.git(['rev-parse', 'HEAD']); };
  const pinned = pin('1'.repeat(40));
  const bumped = pin('2'.repeat(40));
  r.git(['config', 'diff.ignoreSubmodules', 'all']);
  r.git(['config', 'diff.relative', 'true']);
  const hidden = r.cli('ratchet', '--workspace', join(r.cwd, 'src'), '--base', pinned, '--candidate', bumped, '--ratchet', 'deps',
    '--findings', r.file(findings(bumped, legacy)));
  assert.equal(hidden.code, 2, hidden.out);
  assert.deepEqual(hidden.json.reasons.map(x => x.code), ['PROTECTED_INPUT_CHANGED']);
  assert.match(hidden.json.reasons[0].detail, /tools\/scan\/engine/);
});

test('non-ratchetable rules always fail; exceptions need an owner, a scope and an unexpired date', t => {
  const secret = { rule: 'secret', path: 'src/b.js', identity: 'api-key', severity: 'critical', count: 1 };
  const { r, base, candidate } = legacyRepo(t, {
    findings: [...legacy, secret],
    exceptions: [{ fingerprint: fp('src/f.js', 'f->db'), owner: 'platform-team', justification: 'migration in flight', expires: '2026-12-31', maxCount: 1 }],
  });
  const forbidden = r.ratchet(base, candidate, findings(candidate, [...legacy, secret]));
  assert.equal(forbidden.code, 1, 'debt in a non-ratchetable rule is never grandfathered');
  assert.equal(forbidden.json.findings.find(f => f.rule === 'secret').outcome, 'forbidden');

  const excepted = r.ratchet(base, candidate, findings(candidate, [...legacy, edge('src/f.js', 'f->db')]), '--evaluated-at', '2026-12-15');
  assert.equal(excepted.code, 6, excepted.out);
  assert.equal(excepted.json.outcome, 'PASS_WITH_EXCEPTIONS');
  assert.equal(excepted.json.findings.find(f => f.outcome === 'excepted').exception.owner, 'platform-team');
  const exceeded = r.ratchet(base, candidate, findings(candidate, [...legacy, edge('src/f.js', 'f->db', 2)]), '--evaluated-at', '2026-12-15');
  assert.equal(exceeded.code, 1);
  assert.ok(exceeded.json.reasons.some(x => x.code === 'EXCEPTION_EXCEEDED'));
  r.write({ 'src/g.js': '' });
  const late = r.commit('after expiry', '2027-01-02T00:00:00Z');
  const lateFindings = findings(late, [...legacy, edge('src/f.js', 'f->db')]);
  const expired = r.ratchet(base, late, findings(late, [...legacy, edge('src/f.js', 'f->db')]));
  assert.equal(expired.code, 1);
  assert.ok(expired.json.reasons.some(x => x.code === 'EXCEPTION_EXPIRED'));
  // A trusted caller may fix the clock; a malformed one is refused.
  const supplied = r.ratchet(base, late, lateFindings, '--evaluated-at', '2026-12-15');
  assert.equal(supplied.code, 6, supplied.out);
  assert.deepEqual([supplied.json.binding.clock, supplied.json.binding.evaluatedAt], ['supplied', '2026-12-15T00:00:00.000Z']);
  assert.equal(r.ratchet(base, late, lateFindings, '--evaluated-at', '2026-02-30').code, 2);

  // A candidate cannot backdate itself under a base committed after the expiry.
  r.write({ 'src/h.js': '' });
  const laterBase = r.commit('trusted base after expiry', '2027-01-02T00:00:00Z');
  r.write({ 'src/i.js': '' });
  const backdated = r.commit('backdated candidate', '2026-12-30T00:00:00Z');
  const revived = r.ratchet(laterBase, backdated, findings(backdated, [...legacy, edge('src/f.js', 'f->db')]));
  assert.equal(revived.code, 1, revived.out);
  assert.ok(revived.json.reasons.some(x => x.code === 'EXCEPTION_EXPIRED'));
  assert.ok(Date.parse(revived.json.binding.evaluatedAt) >= Date.parse('2027-01-02T00:00:00.000Z'));
  // Nor under a base committed before the expiry: once the real date passes it, a backdated commit gains nothing.
  r.checkout(base);
  r.write({ 'src/j.js': '' });
  const early = r.commit('backdated under an early base', '2026-12-30T00:00:00Z');
  const later = compareRatchet({ cwd: r.cwd, base, candidate: early, ratchet: 'deps', now: Date.parse('2027-02-01T00:00:00Z'),
    findingsBytes: Buffer.from(JSON.stringify(findings(early, [...legacy, edge('src/f.js', 'f->db')]))) });
  assert.equal(later.outcome, 'FAIL');
  assert.ok(later.reasons.some(x => x.code === 'EXCEPTION_EXPIRED'));
  assert.equal(compareRatchet({ cwd: r.cwd, base, candidate: early, ratchet: 'deps', now: Date.parse('2026-12-31T23:00:00Z'),
    findingsBytes: Buffer.from(JSON.stringify(findings(early, [...legacy, edge('src/f.js', 'f->db')]))) }).outcome, 'PASS_WITH_EXCEPTIONS',
    'an exception holds through the end of its expiry day');

  const impossible = legacyRepo(t, { exceptions: [{ fingerprint: fp('src/f.js', 'f->db'), owner: 'x', justification: 'y', expires: '2026-99-99' }] });
  const bad = impossible.r.ratchet(impossible.base, impossible.candidate, findings(impossible.candidate, [...legacy, edge('src/f.js', 'f->db')]));
  assert.equal(bad.code, 2);
  assert.ok(bad.json.reasons.some(x => /not a calendar date/.test(x.detail)));
});

test('VS-T04: a ratchet control is proved when its positive fixture passes and its negative fails at exact revisions', t => {
  const r = repo(t);
  const control = { schemaVersion: 1, id: 'C-NO-NEW-EDGES', version: 1, layer: 'static-analysis', intent: 'No new unsafe dependency edges',
    scope: { paths: ['src/**'], risk: 'V2' }, enforcement: { adapter: 'ratchet', ratchetId: 'deps' }, evidence: { reproRefs: [] },
    ownerRole: 'repository-maintainer', state: 'proposed', provenance: { proposedBy: 'vretro', observations: [] } };
  r.write({ '.vstack/ratchets/deps.json': baseline(), '.vstack/controls/C-NO-NEW-EDGES.json': control, 'src/a.js': '' });
  const base = r.commit('base');
  r.write({ 'src/bad.js': 'import db' });
  const bad = r.commit('negative');
  r.checkout(base);
  r.write({ 'src/a.js': '// fixed' });
  const good = r.commit('positive');
  const negative = r.file(findings(bad, [...legacy, edge('src/bad.js', 'bad->db')]));
  const positive = r.file(findings(good, legacy.slice(1)));
  const prove = (...args) => r.cli('controls', 'prove', '--workspace', r.cwd, '--base', base, '--control', 'C-NO-NEW-EDGES', ...args);

  const proof = prove('--positive', positive, '--negative', negative);
  assert.equal(proof.code, 2, proof.out);
  assert.equal(proof.json.result, 'UNBOUND', 'right outcomes, but this control version records no fixtures yet');
  assert.equal(proof.json.fixturesRecorded, false);
  assert.deepEqual(proof.json.reasons.map(x => x.code), ['FIXTURES_NOT_RECORDED']);
  assert.deepEqual([proof.json.positive.revision, proof.json.positive.outcome, proof.json.negative.revision, proof.json.negative.outcome], [good, 'PASS', bad, 'FAIL']);
  assert.deepEqual(proof.json.control, { id: 'C-NO-NEW-EDGES', version: 1, state: 'proposed', sha256: proof.json.control.sha256, path: '.vstack/controls/C-NO-NEW-EDGES.json' });
  const swapped = prove('--positive', negative, '--negative', positive);
  assert.equal(swapped.code, 1);
  assert.equal(swapped.json.result, 'NOT_PROVEN');

  // The owner records the digests and validates the control in a later trusted revision.
  r.checkout(base);
  r.write({ '.vstack/controls/C-NO-NEW-EDGES.json': { ...control, version: 2, state: 'validated',
    evidence: { reproRefs: [proof.json.negative.ref], positiveFixtureRef: proof.json.positive.ref, negativeFixtureRef: proof.json.negative.ref } } });
  const validated = r.commit('validate control');
  const recorded = prove('--revision', validated, '--positive', positive, '--negative', negative);
  assert.equal(recorded.code, 0, recorded.out);
  assert.equal(recorded.json.result, 'PROVEN');
  assert.equal(recorded.json.fixturesRecorded, true);
  assert.equal(recorded.json.control.version, 2);
  const tampered = prove('--revision', validated, '--positive', r.file(findings(good, legacy.slice(2))), '--negative', negative);
  assert.equal(tampered.code, 2);
  assert.ok(tampered.json.reasons.some(x => x.code === 'FIXTURE_DIGEST_MISMATCH'));
  // A descendant that retargets the control at another ratchet cannot borrow the base's proof.
  r.checkout(base);
  r.write({ '.vstack/controls/C-NO-NEW-EDGES.json': { ...control, version: 2, enforcement: { adapter: 'ratchet', ratchetId: 'other' } } });
  const retargeted = r.commit('retarget');
  assert.deepEqual(prove('--revision', retargeted, '--positive', positive, '--negative', negative).json.reasons.map(x => x.code), ['CONTROL_CHANGED_SINCE_BASE']);
  const unreadable = prove('--positive', join(r.cwd, 'nope.json'), '--negative', join(r.cwd, 'nope2.json'));
  assert.equal(unreadable.code, 2);
  assert.equal(unreadable.json.reasons.filter(x => x.code === 'INVALID_INPUT').length, 2, 'both fixtures are reported');
  assert.equal(r.cli('controls', 'prove', '--workspace', r.cwd, '--base', base, '--control', 'C-UNKNOWN',
    '--positive', positive, '--negative', negative).json.reasons[0].code, 'CONTROL_MISSING');
  assert.equal(r.cli('controls', 'prove', '--workspace', r.cwd, '--base', validated, '--revision', base, '--control', 'C-NO-NEW-EDGES',
    '--positive', positive, '--negative', negative).json.reasons[0].code, 'BASE_NOT_ANCESTOR');
});

test('VS-T04: a check control is proved by a confirmed replay bound to the base, its policy and the control\'s check', t => {
  const r = repo(t);
  const testFile = 'grant.test.mjs';
  const policy = { version: 2, keys: [], rules: [], protected: ['.vstack/**'],
    fallback: { id: 'fallback', level: 'V0', require: ['grant.test'] },
    checks: [{ id: 'grant.test', kinds: ['unit'], source: 'run', level: 'V0', report: 'tap', timeoutMs: 20000,
      argv: ['node', '--test', '--test-reporter=tap', '--test-reporter-destination={report}', testFile] }] };
  const control = { schemaVersion: 1, id: 'C-GRANT', version: 1, layer: 'testing', intent: 'Resumed jobs keep their grant',
    scope: { paths: ['subject.mjs'], risk: 'V1' }, enforcement: { adapter: 'check', checkId: 'grant.test' }, evidence: { reproRefs: [] },
    ownerRole: 'repository-maintainer', state: 'proposed', provenance: { proposedBy: 'vretro', observations: [] } };
  r.write({ 'subject.mjs': 'export default 41;\n', '.vstack/policy.json': policy, '.vstack/controls/C-GRANT.json': control });
  const base = r.commit('base');
  r.write({ 'subject.mjs': 'export default 42;\n', [testFile]: "import test from 'node:test';\nimport assert from 'node:assert/strict';\n" +
    "import value from './subject.mjs';\ntest('grant', () => assert.equal(value, 42));\n" });
  const candidate = r.commit('fix');
  const task = JSON.stringify({ version: 2, id: 'grant', implementer: { id: 'builder', family: 'openai' }, level: 'V0',
    scope: { include: ['**'] }, criteria: [{ id: 'AC', description: 'Replay', checks: ['grant.test'] }] });
  const taskFile = r.file(task);
  const replayed = r.cli('replay', '--workspace', r.cwd, '--base', base, '--candidate', candidate, '--task', taskFile,
    '--task-sha256', sha256(task), '--check', 'grant.test', '--test', testFile, '--name', 'grant');
  assert.equal(replayed.code, 0, replayed.out);
  const replayFile = r.file(replayed.out);
  const prove = (file, extra = []) => r.cli('controls', 'prove', '--workspace', r.cwd, '--base', base, '--control', 'C-GRANT', '--replay', file, ...extra);

  const unbound = prove(replayFile);
  assert.equal(unbound.code, 2, unbound.out);
  assert.equal(unbound.json.result, 'UNBOUND', 'the same replay would fit any control on this check until a version records it');
  assert.deepEqual([unbound.json.replay.base, unbound.json.replay.candidate, unbound.json.replay.result], [base, candidate, 'CONFIRMED']);
  assert.deepEqual(unbound.json.replay.checkStatus, { baseline: 'FAIL', candidate: 'PASS' });
  // The owner records the replay digest in a later trusted revision; only that version is proved.
  const ref = unbound.json.replay.ref;
  r.write({ '.vstack/controls/C-GRANT.json': { ...control, version: 2, state: 'validated',
    evidence: { reproRefs: [ref], positiveFixtureRef: ref, negativeFixtureRef: ref } } });
  const validated = r.commit('validate C-GRANT');
  const proof = prove(replayFile, ['--revision', validated]);
  assert.equal(proof.code, 0, proof.out);
  assert.equal(proof.json.result, 'PROVEN');
  assert.deepEqual([proof.json.control.id, proof.json.control.version, proof.json.fixturesRecorded], ['C-GRANT', 2, true]);
  const another = r.file(replayed.out.replace('"CONFIRMED"', '"CONFIRMED" '));
  assert.ok(prove(another, ['--revision', validated]).json.reasons.some(x => x.code === 'FIXTURE_DIGEST_MISMATCH'),
    'a different replay file cannot borrow the recorded proof');

  const edited = mutate => r.file(JSON.stringify(mutate(JSON.parse(replayed.out))));
  const notConfirmed = prove(edited(x => ({ ...x, result: 'INCONCLUSIVE' })));
  assert.equal(notConfirmed.code, 1);
  assert.equal(notConfirmed.json.result, 'NOT_PROVEN');
  // Replay can confirm the named test while the check as a whole fails; that does not prove the control.
  const checkFailed = prove(edited(x => ({ ...x, candidate: { ...x.candidate, status: 'FAIL' }, reasons: [{ code: 'CANDIDATE_NOT_PASSING', detail: 'other test failed' }] })));
  assert.equal(checkFailed.code, 1, checkFailed.out);
  assert.match(checkFailed.json.reasons.at(-1).detail, /candidate check FAIL/);
  // Any replay reason, even one without a code, or a reasons field that is not a list, spoils the proof.
  for (const reasons of [[{ detail: 'check evidence incomplete' }], 'none', null]) {
    const spoiled = prove(edited(x => ({ ...x, reasons })));
    assert.equal(spoiled.code, 1, `${JSON.stringify(reasons)}: ${spoiled.out}`);
    assert.equal(spoiled.json.result, 'NOT_PROVEN');
  }
  for (const [mutate, why] of [
    [x => ({ ...x, binding: { ...x.binding, base: candidate } }), 'another base'],
    [x => ({ ...x, binding: { ...x.binding, policySha256: 'f'.repeat(64) } }), 'another policy'],
    [x => ({ ...x, candidate: { ...x.candidate, id: 'other.test' } }), 'another check'],
  ]) {
    const out = prove(edited(mutate));
    assert.equal(out.code, 2, why);
    assert.ok(out.json.reasons.some(x => x.code === 'REPLAY_BINDING_MISMATCH'), `${why}: ${out.out}`);
  }
  assert.equal(r.cli('controls', 'prove', '--workspace', r.cwd, '--base', base, '--control', 'C-GRANT', '--positive', replayFile, '--negative', replayFile).code, 2,
    'a check control is not proved with findings fixtures');
});

test('A09: Vocs Code static-budget fileCeilings port to a ratchet baseline that survives the real file', t => {
  const opts = { scannerVersion: 'static-budget@a0af72a' };
  const ported = baselineFromBudget(staticBudget, opts);
  const expected = Object.values(staticBudget.fileCeilings).reduce((n, counts) => n + Object.values(counts).filter(c => c > 0).length, 0);
  assert.equal(ported.findings.length, expected);
  assert.deepEqual(validateBaseline(ported, { fileName: 'static-budget.json' }).errors, []);
  assert.deepEqual(ported.rules.map(x => x.id), Object.keys(staticBudget.ceilings).map(m => `static-budget.${m}`));

  const r = repo(t);
  r.write({ '.vstack/ratchets/static-budget.json': ported, 'src/main/new.ts': '' });
  const base = r.commit('port');
  r.write({ 'src/main/new.ts': 'export {}' });
  const candidate = r.commit('candidate');
  // measure() reports every file in scope, zeros included.
  const full = counts => Object.fromEntries(Object.keys(staticBudget.ceilings).map(m => [m, counts[m] ?? 0]));
  const perFile = { ...Object.fromEntries(Object.entries(staticBudget.fileCeilings).map(([f, c]) => [f, full(c)])), 'src/main/new.ts': full({}) };
  const run = measured => r.cli('ratchet', '--workspace', r.cwd, '--base', base, '--candidate', candidate, '--ratchet', 'static-budget',
    '--findings', r.file(findingsFromMeasurement(staticBudget, { perFile: measured }, { ...opts, revision: candidate })));

  const same = run(perFile);
  assert.equal(same.code, 0, same.out);
  assert.equal(same.json.summary.unchanged, expected);

  const [down, up] = Object.entries(staticBudget.fileCeilings).filter(([, c]) => c.nonNull >= 3).map(([file]) => file);
  assert.ok(down && up, 'fixture has two files with three or more nonNull assertions');
  const traded = structuredClone(perFile);
  traded[down].nonNull -= 2;
  traded[up].nonNull += 1;
  const tradedOut = run(traded);
  assert.equal(tradedOut.code, 1, 'total nonNull fell by one, yet one file grew: fails, like comparePerFile');
  assert.deepEqual([tradedOut.json.summary.reduced, tradedOut.json.summary.worsened], [1, 1]);
  assert.equal(tradedOut.json.findings.find(f => f.outcome === 'worsened').path, up);
  const fresh = structuredClone(perFile);
  fresh['src/main/new.ts'].swallowedCatch = 1;
  assert.deepEqual(run(fresh).json.findings.filter(f => f.outcome === 'new').map(f => [f.path, f.rule]), [['src/main/new.ts', 'static-budget.swallowedCatch']]);
  const scopeChanged = r.cli('ratchet', '--workspace', r.cwd, '--base', base, '--candidate', candidate, '--ratchet', 'static-budget', '--findings',
    r.file(findingsFromMeasurement({ ...staticBudget, scope: ['src'] }, { perFile }, { ...opts, revision: candidate })));
  assert.deepEqual(scopeChanged.json.reasons.map(x => x.code), ['CONFIG_CHANGED'], 'narrowing the scanned scope cannot clear debt');

  // The CLI adapter produces the same baseline and findings.
  const budgetFile = r.file(staticBudget);
  const adapted = r.cli('ratchet', 'adapt', '--adapter', 'static-budget', '--budget', budgetFile, '--scanner-version', opts.scannerVersion);
  assert.equal(adapted.code, 0, adapted.out);
  assert.deepEqual(adapted.json, ported);
  const adaptedFindings = r.cli('ratchet', 'adapt', '--adapter', 'static-budget', '--budget', budgetFile, '--scanner-version', opts.scannerVersion,
    '--measured', r.file({ perFile }), '--revision', candidate);
  assert.deepEqual(adaptedFindings.json, findingsFromMeasurement(staticBudget, { perFile }, { ...opts, revision: candidate }));
  assert.equal(r.cli('ratchet', 'adapt', '--adapter', 'eslint', '--budget', budgetFile, '--scanner-version', 'x').code, 2);
  assert.equal(r.cli('ratchet', 'adapt', '--adapter', 'static-budget', '--budget', budgetFile, '--scanner-version', 'x', '--revision', candidate).code, 2);
  // A missing or empty measurement is missing evidence, never zero findings.
  for (const measured of [{ perFile: null }, { perFile: {} }, { perFile: [] }, {}]) {
    assert.equal(r.cli('ratchet', 'adapt', '--adapter', 'static-budget', '--budget', budgetFile, '--scanner-version', 'x',
      '--measured', r.file(measured), '--revision', candidate).code, 2, JSON.stringify(measured));
  }
  // A null or missing count inside a measurement is missing evidence too.
  const someFile = Object.keys(perFile)[0];
  for (const counts of [{ ...perFile[someFile], nonNull: null }, Object.fromEntries(Object.entries(perFile[someFile]).filter(([m]) => m !== 'nonNull'))]) {
    assert.throws(() => findingsFromMeasurement(staticBudget, { perFile: { ...perFile, [someFile]: counts } }, { ...opts, revision: candidate }),
      /must be a non-negative integer|missing from the measurement/);
  }
  // A file that still exists but was not read cannot have its debt counted as removed.
  r.write({ 'relay/src/account.ts': '// still here' });
  const withFile = r.commit('file still present');
  const { 'relay/src/account.ts': _skipped, ...partial } = perFile;
  const unscanned = r.cli('ratchet', '--workspace', r.cwd, '--base', base, '--candidate', withFile, '--ratchet', 'static-budget',
    '--findings', r.file(findingsFromMeasurement(staticBudget, { perFile: partial }, { ...opts, revision: withFile })));
  assert.equal(unscanned.code, 2, unscanned.out);
  assert.deepEqual(unscanned.json.reasons.map(x => x.code), ['UNSCANNED_PATH']);
  // A global ceiling tighter than the per-file sum cannot be ported per file without loosening it.
  const nonNullSum = Object.values(staticBudget.fileCeilings).reduce((n, c) => n + (c.nonNull ?? 0), 0);
  assert.ok(nonNullSum <= staticBudget.ceilings.nonNull, 'the real budget is consistent');
  const tight = { ...staticBudget, ceilings: { ...staticBudget.ceilings, nonNull: nonNullSum - 1 } };
  assert.throws(() => baselineFromBudget(tight, opts), /global ceiling for nonNull/);
});
