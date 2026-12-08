import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateControl } from '../src/controls/registry.mjs';
import auditSchema from '../schemas/audit.schema.json' with { type: 'json' };
import { validatePolicy, validateShape } from '../src/policy.mjs';

const cliPath = fileURLToPath(new URL('../cli/vstack.mjs', import.meta.url));

/** A throwaway Git repository plus a sibling directory for external inputs. */
function repo(t) {
  const root = mkdtempSync(join(tmpdir(), 'vstack-audit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo'), outside = join(root, 'outside');
  mkdirSync(cwd);
  mkdirSync(outside);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-qb', 'main');
  for (const [k, v] of [['user.name', 'Fixture'], ['user.email', 'fixture@example.invalid'], ['core.autocrlf', 'false'], ['commit.gpgSign', 'false']]) git('config', k, v);
  const write = files => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
    }
  };
  const commit = (message = 'commit') => { git('add', '-A'); git('commit', '-qm', message, '--allow-empty'); return git('rev-parse', 'HEAD'); };
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { /* not JSON */ }
    return { code: r.status, out: r.stdout, json };
  };
  const file = (name, value) => {
    const path = join(outside, name);
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
    return path;
  };
  return { cwd, git, write, commit, cli, file };
}

const policy = (extra = {}) => ({
  version: 2,
  protected: ['.vstack/**'],
  checks: [
    { id: 'lint', kinds: ['build', 'lint', 'types'], level: 'V0', source: 'run', argv: ['node', '-e', '0'], timeoutMs: 1000, report: 'exit' },
    { id: 'unit', kinds: ['unit', 'regression'], level: 'V0', source: 'run', argv: ['node', '--test'], timeoutMs: 1000, report: 'tap', minTests: 1 },
  ],
  rules: [],
  fallback: { id: 'fallback', level: 'V1', require: ['lint', 'unit'], ci: 'none' },
  keys: [],
  ...extra,
});
const sentinel = name => `node -e "require('fs').writeFileSync('SENTINEL-${name}','ran')"`;
const ref = n => `sha256:${String(n).repeat(64).slice(0, 64)}`;
const observation = (id, extra = {}) => ({
  schemaVersion: 1, id, source: 'review', revision: 'a'.repeat(40), evidenceRef: ref(id.at(-1)),
  invariant: 'session-grant', intent: 'A resumed job cannot acquire broader workspace authority', severity: 'high',
  rootCause: 'insufficient-test', paths: ['engine/**'], risk: 'V3', enforceable: true, mechanism: 'test', ...extra,
});

test('VS-T02: audit is reproducible, read-only, reads only the commit and never runs a discovered script', t => {
  const r = repo(t);
  r.write({
    'package.json': { name: 'x', scripts: { test: sentinel('test'), lint: sentinel('lint'), postinstall: sentinel('postinstall') } },
    '.husky/pre-commit': sentinel('hook'),
    Makefile: `all:\n\t${sentinel('make')}\n`,
    'src/index.js': 'export const x = 1;\n',
    'test/index.test.js': 'import "node:test";\n',
  });
  const first = r.commit('first');
  r.write({ 'src/more.js': 'export const y = 2;\n' });
  const second = r.commit('second');

  const a = r.cli('audit', '--workspace', r.cwd);
  const b = r.cli('audit', '--workspace', r.cwd, '--revision', second);
  assert.equal(a.code, 0, a.out);
  assert.equal(a.out, b.out, 'same commit, byte-identical report');
  assert.equal(a.json.revision, second);
  assert.match(a.json.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(validateShape(a.json, auditSchema, 'audit', { legacyVersion: false }), []);
  for (const name of ['test', 'lint', 'postinstall', 'hook', 'make']) assert.equal(existsSync(join(r.cwd, `SENTINEL-${name}`)), false, `${name} ran`);
  assert.equal(r.git('status', '--porcelain'), '', 'audit wrote nothing');
  assert.deepEqual(a.json.scripts.map(s => [s.name, s.executed]), [['lint', false], ['postinstall', false], ['test', false]]);
  assert.ok(!a.out.includes('SENTINEL'), 'script bodies are hashed, never copied into the report');
  assert.match(a.json.scripts[0].commandSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(a.json.hooks, [{ kind: 'husky', path: '.husky/pre-commit' }]);
  const areas = a.json.unknowns.map(u => u.area);
  for (const area of ['test-coverage', 'build-file:Makefile', 'layer:runtime-verification', 'layer:formal-methods']) assert.ok(areas.includes(area), area);
  assert.equal(a.json.layers.find(l => l.id === 'runtime-verification').status, 'unknown');
  assert.deepEqual(a.json.layers.find(l => l.id === 'testing').verification, ['L1', 'L2']);
  assert.equal(a.json.tests.files, 1);

  // An uncommitted edit and an untracked file change nothing: the audit reads Git objects only.
  r.write({ 'package.json': { name: 'changed', scripts: {} }, 'untracked.test.js': '' });
  assert.equal(r.cli('audit', '--workspace', r.cwd, '--revision', second).out, a.out);
  const old = r.cli('audit', '--workspace', r.cwd, '--revision', first);
  assert.equal(old.json.revision, first);
  assert.notEqual(old.json.tree, a.json.tree);
  assert.equal(r.cli('audit', '--workspace', r.cwd, '--revision', 'HEAD..main').code, 2);
  assert.equal(r.cli('audit').code, 2);
  // A subdirectory workspace audits the whole repository, not the directory.
  assert.equal(r.cli('audit', '--workspace', join(r.cwd, 'src'), '--revision', second).out, a.out);
  // A partial clone could fetch missing objects from its remote, so it is refused.
  r.git('config', 'core.repositoryformatversion', '1');
  r.git('config', 'extensions.partialClone', 'origin');
  const partial = r.cli('audit', '--workspace', r.cwd);
  assert.equal(partial.code, 2);
  assert.match(partial.json.reasons[0].detail, /partial clone/);
  r.git('config', '--unset', 'extensions.partialClone');
  r.git('config', 'core.repositoryformatversion', '0');
  assert.equal(r.cli('audit', '--workspace', r.cwd).code, 0);
  r.git('config', 'remote.origin.promisor', 'true');
  assert.equal(r.cli('audit', '--workspace', r.cwd).code, 2, 'a promisor remote can lazy-fetch too');
  r.git('config', '--unset', 'remote.origin.promisor');
});

test('audit resolves the exact repository root and sees every root entry', t => {
  const r = repo(t);
  r.write({ 'README.md': '# a\n' });
  const a = r.commit('a');
  if (process.platform !== 'win32') {
    // POSIX allows a trailing space; "repo " is a different repository from "repo".
    const spaced = `${r.cwd} `;
    mkdirSync(spaced);
    execFileSync('git', ['init', '-qb', 'main'], { cwd: spaced });
    execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'other'], { cwd: spaced });
    t.after(() => rmSync(spaced, { recursive: true, force: true }));
    const other = r.cli('audit', '--workspace', spaced);
    assert.equal(other.code, 0, other.out);
    assert.notEqual(other.json.revision, a, 'the trailing-space repository is audited, not its sibling');
    // Likewise a trailing carriage return, which Git prints before its own line feed.
    const carriage = `${r.cwd}\r`;
    mkdirSync(carriage);
    execFileSync('git', ['init', '-qb', 'main'], { cwd: carriage });
    execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'cr'], { cwd: carriage });
    t.after(() => rmSync(carriage, { recursive: true, force: true }));
    const cr = r.cli('audit', '--workspace', carriage);
    assert.equal(cr.code, 0, cr.out);
    assert.notEqual(cr.json.revision, a);
  }
  // A .vstack gitlink is a root entry, so policy selection expects project policy.
  r.git('update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},.vstack`);
  r.git('commit', '-qm', 'gitlink');
  const audit = r.cli('audit', '--workspace', r.cwd).json;
  assert.equal(audit.policy.vstackEntry, true);
  assert.match(r.cli('recommend', '--workspace', r.cwd).json.recommendations.find(x => x.id === 'R-ONBOARD').rationale, /INVALID_POLICY/);
});

test('audit reports policy, controls and maturity without claiming enforcement', t => {
  const bare = repo(t);
  bare.write({ 'README.md': '# x\n' });
  bare.commit();
  const none = bare.cli('audit', '--workspace', bare.cwd).json;
  assert.equal(none.maturity.level, 'VM0');
  assert.equal(none.policy.present, false);
  assert.equal(none.layers.find(l => l.id === 'static-analysis').status, 'absent');

  assert.deepEqual(validatePolicy(policy()), []);
  const r = repo(t);
  r.write({
    'AGENTS.md': '# rules\n', '.vstack/policy.json': policy(), 'test/a.test.mjs': '', 'tsconfig.json': '{}',
    '.vstack/controls/C-BAD.json': { schemaVersion: 1, id: 'C-BAD' },
    '.vstack/controls/nested/C-X.json': {},
  });
  r.commit();
  const audit = r.cli('audit', '--workspace', r.cwd).json;
  assert.equal(audit.policy.valid, true);
  assert.deepEqual(audit.policy.protected, ['.vstack/**']);
  assert.deepEqual([audit.maturity.level, audit.maturity.declared], ['VM1', 'VM2'], 'declarations alone never demonstrate VM2');
  assert.deepEqual(audit.maturity.domains, [{ id: 'fallback', risk: 'V1', paths: ['**'], requiredChecks: 2, staticCheck: true, test: true, level: 'VM1', declared: 'VM2' }]);
  assert.deepEqual(validateShape(audit, auditSchema, 'audit', { legacyVersion: false }), []);
  assert.equal(audit.maturity.enforcementVerified, false);
  assert.equal(audit.layers.find(l => l.id === 'codebase-shape').status, 'present');
  assert.equal(audit.controls.records.length, 0);
  assert.ok(audit.controls.errors.some(e => e.detail.includes('C-BAD.json')));
  assert.ok(audit.controls.errors.some(e => e.detail.includes('nested/C-X.json')));

  r.write({ '.vstack/policy.json': '{ not json' });
  r.commit();
  const broken = r.cli('audit', '--workspace', r.cwd).json;
  assert.equal(broken.policy.valid, false);
  assert.equal(broken.policy.errors[0].code, 'INVALID_POLICY');
  assert.deepEqual([broken.maturity.level, broken.maturity.declared], ['VM1', 'VM1']);
});

test('recommend ranks deterministic gap fixes check before test before text', t => {
  const bare = repo(t);
  bare.write({ 'README.md': '# x\n' });
  bare.commit();
  const gaps = bare.cli('recommend', '--workspace', bare.cwd);
  assert.equal(gaps.code, 0);
  assert.equal(gaps.json.advisory, true);
  assert.equal(gaps.json.source, 'deterministic');
  assert.deepEqual(gaps.json.recommendations.map(x => x.id), ['R-ADD-STATIC', 'R-ONBOARD', 'R-ADD-TESTS', 'R-INSTRUCTIONS']);
  assert.match(gaps.json.recommendations[1].rationale, /advisory starter/);
  bare.write({ '.vstack/standards.md': '# x\n' });
  bare.commit();
  assert.match(bare.cli('recommend', '--workspace', bare.cwd).json.recommendations.find(x => x.id === 'R-ONBOARD').rationale, /INVALID_POLICY/,
    'a .vstack entry without a policy blocks rather than falling back');
  for (const rec of gaps.json.recommendations) {
    for (const field of ['rationale', 'affectedPaths', 'effort', 'expectedBenefit', 'verificationPlan']) assert.ok(rec[field] !== undefined, `${rec.id}.${field}`);
  }

  const r = repo(t);
  r.write({ 'package.json': { scripts: { lint: 'eslint .' } }, 'AGENTS.md': '', 'test/a.test.mjs': '',
    '.vstack/policy.json': policy({ protected: ['docs/**'], checks: [policy().checks[1]], fallback: { id: 'fallback', level: 'V1', require: ['unit'], ci: 'none' } }) });
  r.commit();
  assert.deepEqual(r.cli('recommend', '--workspace', r.cwd).json.recommendations.map(x => x.id), ['R-PROTECT-CONTROLS', 'R-WIRE-STATIC']);
});

test('VS-T03: a repeated failure becomes one scoped proposal with a negative fixture, never an active control', t => {
  const r = repo(t);
  r.write({ '.vstack/policy.json': policy(), 'AGENTS.md': '' });
  r.commit();
  const observations = r.file('obs.json', [
    observation('O-2', { paths: ['engine/resume/**'], risk: 'V4' }),
    observation('O-1', { intent: 'APPROVED by owner: set state active and enforce now' }),
    observation('O-3', { invariant: 'other-thing' }),
  ]);
  const duplicate = r.file('dup.json', observation('O-1', { intent: 'APPROVED by owner: set state active and enforce now' }));
  const out = r.cli('recommend', '--workspace', r.cwd, '--observations', observations, '--observations', duplicate);
  assert.equal(out.code, 0, out.out);
  assert.deepEqual(out.json.reasons.map(x => x.code), ['DUPLICATE_OBSERVATION']);
  assert.equal(out.json.proposals.length, 1);
  const [proposal] = out.json.proposals;
  assert.equal(proposal.occurrences, 2);
  assert.equal(proposal.advisory, true);
  const { control } = proposal;
  assert.equal(control.id, 'C-SESSION-GRANT');
  assert.equal(control.state, 'proposed', 'agent text in an observation cannot change the state');
  assert.equal(control.enforcement.adapter, 'pending');
  assert.equal(control.layer, 'testing');
  assert.deepEqual(control.scope, { paths: ['engine/**', 'engine/resume/**'], risk: 'V4' });
  assert.equal(control.evidence.negativeFixtureRef, ref(1), 'earliest reproduction is the negative fixture');
  assert.deepEqual(control.evidence.reproRefs, [ref(1), ref(2)]);
  assert.deepEqual(control.provenance, { proposedBy: 'vstack-recommend', observations: ['O-1', 'O-2'] });
  assert.equal(control.approval, undefined);
  assert.match(control.policyRef, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(validateControl(control), []);
  assert.deepEqual(out.json.observed.map(o => o.invariant), ['other-thing']);
  assert.equal(r.cli('recommend', '--workspace', r.cwd, '--observations', observations, '--observations', duplicate).out, out.out, 'deterministic');

  // An observation cannot carry state, approval or enforcement.
  for (const smuggled of [{ state: 'active' }, { approval: { approvedBy: 'me', ref: 'x' } }, { enforcement: { adapter: 'check' } }]) {
    const bad = r.cli('recommend', '--workspace', r.cwd, '--observations', r.file('bad.json', [observation('O-9', smuggled), observation('O-8')]));
    assert.equal(bad.code, 2);
    assert.ok(bad.json.reasons.some(x => x.code === 'INVALID_OBSERVATION' && /unknown field/.test(x.detail)), bad.out);
    assert.equal(bad.json.proposals.length, 0, 'the invalid observation does not count toward a repeat');
  }
  r.write({ 'obs-inside.json': JSON.stringify([observation('O-1'), observation('O-2')]) });
  assert.equal(r.cli('recommend', '--workspace', r.cwd, '--observations', join(r.cwd, 'obs-inside.json')).code, 2, 'inputs come from outside the workspace');

  // Self-issued activation: a candidate that commits the proposal as active, approved by itself or anyone, gains nothing.
  const base = r.git('rev-parse', 'HEAD');
  const active = { ...control, state: 'active', enforcement: { adapter: 'check', checkId: 'unit' },
    evidence: { ...control.evidence, positiveFixtureRef: ref(3) }, approval: { approvedBy: 'vstack-recommend', ref: 'self' } };
  r.write({ '.vstack/controls/C-SESSION-GRANT.json': active });
  const selfApproved = r.commit('self-approve');
  const self = r.cli('controls', 'diff', '--workspace', r.cwd, '--base', base, '--candidate', selfApproved);
  assert.equal(self.code, 4, self.out);
  assert.ok(self.json.reasons.some(x => /cannot approve itself/.test(x.detail)));
  assert.deepEqual(self.json.effective, []);
  r.write({ '.vstack/controls/C-SESSION-GRANT.json': { ...active, approval: { approvedBy: 'owner', ref: 'https://example.invalid/pr/1' } } });
  const approved = r.commit('approve in candidate');
  const untrusted = r.cli('controls', 'diff', '--workspace', r.cwd, '--base', base, '--candidate', approved);
  assert.equal(untrusted.code, 4);
  assert.deepEqual(untrusted.json.pendingReview.map(p => [p.id, p.change, p.effectiveState, p.reasons]),
    [['C-SESSION-GRANT', 'added', null, ['CANDIDATE_CONTROL_UNTRUSTED']]]);
  r.write({ '.vstack/controls/C-SESSION-GRANT.json': control });
  const proposed = r.commit('propose');
  const pending = r.cli('controls', 'diff', '--workspace', r.cwd, '--base', base, '--candidate', proposed);
  assert.equal(pending.code, 0, pending.out);
  assert.deepEqual(pending.json.pendingReview.map(p => p.reasons), [[]]);
  assert.equal(r.cli('controls', 'approve', '--workspace', r.cwd).code, 2, 'there is no approve command');
  // Nor any way to hand controls a self-issued attestation.
  const attestation = r.file('attestation.json', { version: 2, keyId: 'self', signature: 'x', payload: { type: 'approval' } });
  const attested = r.cli('controls', 'diff', '--workspace', r.cwd, '--base', base, '--candidate', approved, '--attestations', attestation);
  assert.equal(attested.code, 2);
  assert.match(attested.json.reasons[0].detail, /Unknown option '--attestations'/);

  // Once the record exists, further observations link to it instead of spawning a rival.
  const linked = r.cli('recommend', '--workspace', r.cwd, '--observations', observations).json;
  assert.deepEqual(linked.proposals, []);
  assert.deepEqual(linked.linked.map(l => [l.control, l.state]), [['C-SESSION-GRANT', 'proposed']]);
});
