import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ingestRun, ingestRuns, tasksDigest } from '../src/eval/ingest.mjs';
import { sha256 } from '../src/policy.mjs';

const cliPath = fileURLToPath(new URL('../cli/vstack.mjs', import.meta.url));
const ref = c => `sha256:${c.repeat(64)}`;
const pins = (extra = {}) => ({ harness: 'pi@1.4.0', adapterVersion: '1', modelRoute: 'scripted', reasoning: 'none', contextProfile: 'default@1',
  tools: 'read,grep', permissionProfile: 'read-only', skillRevision: 'vfeature@abc123', ruleRevision: 'rules@1', controlRevision: 'controls@1', ...extra });

/** Two tasks, three trials each, per profile. Statuses come from a per-profile list in trial order. */
function run({ kind = 'skill', candidatePins = { skillRevision: 'vfeature@def456' }, statuses, usage = () => undefined, ...extra } = {}) {
  const outcome = statuses ?? { base: ['passed', 'failed', 'passed', 'passed', 'blocked', 'passed'], cand: ['passed', 'passed', 'passed', 'passed', 'unsupported', 'passed'] };
  const trials = [];
  for (const profile of ['base', 'cand']) {
    let i = 0;
    for (const task of ['t-plan', 't-fix']) {
      for (let trial = 1; trial <= 3; trial++) {
        const status = outcome[profile][i++];
        const u = usage(profile, task, trial);
        trials.push({ task, profile, trial, status, ...(status === 'failed' ? { category: 'scope-violation' } : {}), ...(u ? { usage: u } : {}) });
      }
    }
  }
  return {
    schemaVersion: 1, id: `run-${kind}`, producer: { name: 'vstack-fixture', version: '1' },
    suite: { id: 'engineering-tasks', version: '2026.12', digest: ref('a'), heldOut: true },
    variable: { kind, name: kind === 'skill' ? 'vfeature' : 'context profile' },
    grader: { id: 'repo-tests', version: '1', digest: ref('b'), kind: 'deterministic', independent: true },
    environment: { isolation: 'native', snapshot: 'f'.repeat(40), fixturesDigest: ref('c') },
    live: { calls: false },
    plan: { trialsPerTask: 3, tasks: ['t-plan', 't-fix'], successThreshold: 0.8 },
    profiles: [{ id: 'base', role: 'baseline', pins: pins() }, { id: 'cand', role: 'candidate', pins: pins(candidatePins) }],
    trials,
    ...extra,
  };
}
const codes = result => result.reasons.map(r => r.code);

test('VS-T08: a pinned, repeated, independently graded comparison is ingested with outcomes kept apart', () => {
  const result = ingestRun(run({ usage: (profile, task) => task === 't-plan' ? { inputTokens: profile === 'base' ? 1000 : 800, modelCalls: 2 } : undefined }));
  assert.equal(result.outcome, 'ACCEPTED', JSON.stringify(result.reasons));
  const [base, cand] = result.profiles;
  assert.deepEqual([base.passed, base.failed, base.blocked, base.unsupported, base.graded, base.attempted], [4, 1, 1, 0, 5, 6]);
  // Pass rate is correct over attempted trials: the blocked trial counts against the baseline.
  assert.equal(base.passRate, 4 / 6);
  assert.equal(base.gradedPassRate, 0.8);
  assert.equal(base.meetsThreshold, false);
  assert.deepEqual([cand.passed, cand.unsupported, cand.graded, cand.passRate, cand.gradedPassRate, cand.meetsThreshold], [5, 1, 5, 5 / 6, 1, true]);
  assert.deepEqual(base.failureCategories, [{ category: 'scope-violation', trials: 1 }]);
  // Usage is reported where measured and counted as unavailable elsewhere; nothing is estimated.
  assert.deepEqual(base.usage.inputTokens, { measured: 3, unavailable: 3, min: 1000, median: 1000, max: 1000 });
  assert.deepEqual(base.usage.outputTokens, { measured: 0, unavailable: 6 });
  assert.equal(result.comparison.pin, 'skillRevision');
  assert.ok(Math.abs(result.comparison.passRateDelta - 1 / 6) < 1e-9);
  assert.deepEqual(result.trust, { grader: 'declared', suite: 'declared', tasks: 'declared', liveApproval: 'not-needed' });
  assert.deepEqual(result.comparison.perTask.map(t => [t.task, t.baseline.passed, t.candidate.passed]), [['t-fix', 2, 2], ['t-plan', 2, 3]]);

  const blocked = [
    [run({ candidatePins: { skillRevision: 'vfeature@def456', modelRoute: 'other' } }), 'CONFOUNDED_COMPARISON'],
    [run({ candidatePins: {} }), 'NO_VARIABLE_CHANGE'],
    [run({ grader: { id: 'self', version: '1', digest: ref('b'), kind: 'model', independent: false } }), 'GRADER_NOT_INDEPENDENT'],
    [run({ live: { calls: true, route: 'anthropic/claude-sonnet-5-5' } }), 'UNAUTHORIZED_LIVE_RUN'],
    [run({ plan: { trialsPerTask: 3, tasks: ['t-plan', 't-fix', 't-review'], successThreshold: 0.8 } }), 'INCOMPLETE_RUN'],
    [run({ plan: { trialsPerTask: 3, tasks: ['t-plan', 't-fix'] } }), 'INVALID_EVAL_RUN'],
  ];
  for (const [record, code] of blocked) {
    const out = ingestRun(record);
    assert.equal(out.outcome, 'BLOCKED', code);
    assert.ok(codes(out).includes(code), `${code}: ${JSON.stringify(out.reasons)}`);
  }
  const dropped = run();
  dropped.trials = dropped.trials.filter(t => !(t.profile === 'cand' && t.task === 't-fix' && t.trial === 2));
  assert.ok(codes(ingestRun(dropped)).includes('INCOMPLETE_RUN'), 'a failed trial cannot be dropped');
  const doubled = run();
  doubled.trials.push(doubled.trials[0]);
  assert.ok(codes(ingestRun(doubled)).includes('DUPLICATE_TRIAL'));
  const mismatched = run();
  for (const t of mismatched.trials) if (t.profile === 'cand' && t.task === 't-fix') t.task = 't-other';
  assert.ok(codes(ingestRun(mismatched)).includes('UNMATCHED_TASKS'));
  // Both profiles swapping a planned task for an easier one still blocks: the plan names the tasks.
  const swapped = run();
  for (const t of swapped.trials) if (t.task === 't-fix') t.task = 't-other';
  assert.deepEqual([...new Set(codes(ingestRun(swapped)))], ['INCOMPLETE_RUN', 'UNPLANNED_TASK']);
  // VS-T07: a record that swaps its grader or suite cannot pass trusted pins.
  const pinned = { graderDigest: ref('b'), suiteDigest: ref('a') };
  assert.equal(ingestRun(run(), 'run', pinned).outcome, 'ACCEPTED');
  assert.deepEqual(ingestRun(run(), 'run', pinned).trust, { grader: 'pinned', suite: 'pinned', tasks: 'declared', liveApproval: 'not-needed' });
  const regraded = ingestRun(run({ grader: { id: 'lenient', version: '2', digest: ref('9'), kind: 'deterministic', independent: true } }), 'run', pinned);
  assert.deepEqual(codes(regraded), ['UNTRUSTED_GRADER']);
  assert.deepEqual(codes(ingestRun(run({ suite: { id: 'easier', version: '1', digest: ref('8'), heldOut: true } }), 'run', pinned)), ['UNTRUSTED_SUITE']);
  // The suite pin names the suite, not the task list; a task-list pin binds the plan.
  const planPin = { ...pinned, tasksDigest: tasksDigest(['t-fix', 't-plan']) };
  assert.equal(ingestRun(run(), 'run', planPin).outcome, 'ACCEPTED');
  assert.equal(ingestRun(run(), 'run', planPin).plan.tasksDigest, planPin.tasksDigest);
  const replanned = run({ plan: { trialsPerTask: 3, tasks: ['t-plan', 't-other'], successThreshold: 0.8 } });
  for (const trial of replanned.trials) if (trial.task === 't-fix') trial.task = 't-other';
  assert.equal(ingestRun(replanned, 'run', pinned).outcome, 'ACCEPTED', 'without a task pin the substitution is only declared');
  assert.deepEqual(codes(ingestRun(replanned, 'run', planPin)), ['UNTRUSTED_PLAN']);
  assert.equal(ingestRun(run({ live: { calls: true, route: 'anthropic/claude-sonnet-5-5', approvalRef: 'owner cap 2026-12-08', budget: { limit: 5, unit: 'usd' } } })).outcome, 'ACCEPTED');
  assert.equal(ingestRun({ ...run(), extra: true }).outcome, 'BLOCKED');
  const single = run();
  single.profiles = [single.profiles[0]];
  single.trials = single.trials.filter(t => t.profile === 'base');
  const baselineOnly = ingestRun(single);
  assert.equal(baselineOnly.outcome, 'ACCEPTED', 'a baseline manifest alone is a valid record');
  assert.equal(baselineOnly.comparison, null);
});

test('VS-T14: context-profile and skill runs stay separate, are counted once and promote nothing', t => {
  const context = run({ kind: 'context-profile', candidatePins: { contextProfile: 'trimmed@2' }, producer: { name: 'vocs-code/benchmark-context', version: '0.1.0' } });
  const skill = run();
  const result = ingestRuns([{ record: context, where: 'context.json', sha256: 'x' }, { record: skill, where: 'skill.json', sha256: 'y' }]);
  assert.equal(result.outcome, 'ACCEPTED');
  assert.equal(result.promotion, 'none');
  assert.deepEqual(result.runs.map(r => [r.variable.kind, r.comparison.pin]), [['context-profile', 'contextProfile'], ['skill', 'skillRevision']]);
  const confounded = ingestRun(run({ kind: 'context-profile', candidatePins: { contextProfile: 'trimmed@2', skillRevision: 'vfeature@def456' } }));
  assert.ok(codes(confounded).includes('CONFOUNDED_COMPARISON'), 'a context run that also changes the skill cannot attribute the effect');
  const twice = ingestRuns([{ record: skill, where: 'a.json' }, { record: skill, where: 'b.json' }]);
  assert.equal(twice.outcome, 'BLOCKED');
  assert.deepEqual(codes(twice), ['DUPLICATE_RUN']);

  const dir = mkdtempSync(join(tmpdir(), 'vstack-eval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = join(dir, 'context.json'), b = join(dir, 'skill.json');
  writeFileSync(a, JSON.stringify(context));
  writeFileSync(b, JSON.stringify(skill));
  const cli = (...args) => spawnSync(process.execPath, [cliPath, 'eval', ...args], { encoding: 'utf8' });
  const ok = cli('--run', a, '--run', b);
  assert.equal(ok.status, 0, ok.stdout);
  const json = JSON.parse(ok.stdout);
  assert.match(json.runs[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(json.kind, 'eval');
  assert.equal(cli('--run', a, '--run', a).status, 2);
  assert.equal(cli().status, 2);
  const pinned = cli('--run', b, '--grader-digest', ref('7'));
  assert.equal(pinned.status, 2);
  assert.deepEqual(JSON.parse(pinned.stdout).reasons.map(r => r.code), ['UNTRUSTED_GRADER']);
  // Every unreadable input is reported, not only the first.
  const broken = join(dir, 'broken.json');
  writeFileSync(broken, '{ nope');
  const both = cli('--run', broken, '--run', join(dir, 'missing.json'), '--run', b);
  assert.equal(both.status, 2);
  const out = JSON.parse(both.stdout);
  assert.equal(out.reasons.filter(r => r.code === 'INVALID_INPUT').length, 2);
  assert.equal(out.runs.length, 1, 'the readable run is still ingested');
});

test('DI4: a real context benchmark record from Vocs Code ingests cleanly, and its pins hold', () => {
  // The unmodified output of Vocs Code's benchmark runner; test/fixtures/eval/README.md says where
  // it came from. What the test expects of it is written here, not read back from the record, so
  // another record in its place fails.
  const file = fileURLToPath(new URL('./fixtures/eval/vocs-code-context-benchmark.eval-run.json', import.meta.url));
  const bytes = readFileSync(file);
  assert.equal(sha256(bytes), '9974fb35d5f56f0f0083118b07e9b019aa19ba69fac8d97daa4f64feab0f3d4b', 'the fixture is the file the README describes');
  const record = JSON.parse(bytes.toString('utf8'));
  const id = 'ctx-m2-baseline.66139d573c5c.7bb363b9';
  const trials = 6;
  // The pins a controller would hold: Vocs Code's graders, its task suite and the three planned tasks.
  const pins = {
    graderDigest: 'sha256:a02586ebfd6af0a58a339e007b27ec2d323c87e8adbd414c69ba132e53ef935e',
    suiteDigest: 'sha256:a725b3a097daf91ed67998fd9bcfff5df0d7cba9344845625c114b59064829da',
    tasksDigest: tasksDigest(['read-and-report', 'read-then-edit', 'write-new-file']),
  };

  // As declared.
  const declared = ingestRun(record, 'fixture');
  assert.equal(declared.outcome, 'ACCEPTED');
  assert.deepEqual(declared.reasons, []);
  assert.equal(declared.id, id);
  assert.deepEqual(declared.trust, { grader: 'declared', suite: 'declared', tasks: 'declared', liveApproval: 'not-needed' });

  // One pinned baseline profile: a measurement of the native context, not a comparison.
  assert.equal(declared.variable.kind, 'context-profile');
  assert.equal(declared.comparison, null);
  assert.equal(declared.profiles.length, 1);
  const [baseline] = declared.profiles;
  assert.deepEqual({ role: baseline.role, attempted: baseline.attempted, passed: baseline.passed, passRate: baseline.passRate, meetsThreshold: baseline.meetsThreshold },
    { role: 'baseline', attempted: trials, passed: trials, passRate: 1, meetsThreshold: true });

  // The producer leaves out what it did not measure: its scripted provider's token counts are
  // synthetic, so only the request count and the elapsed time are there.
  const { modelCalls, elapsedMs, ...unmeasured } = baseline.usage;
  assert.deepEqual(Object.keys(unmeasured).sort(), ['cachedTokens', 'inputTokens', 'interventions', 'outputTokens', 'toolCalls']);
  for (const [key, value] of Object.entries(unmeasured)) assert.deepEqual(value, { measured: 0, unavailable: trials }, key);
  assert.equal(modelCalls.measured, trials);
  assert.equal(elapsedMs.measured, trials);
  assert.equal(record.live.calls, false);

  // With the controller's pins, and with each one wrong in turn.
  const pinned = ingestRun(record, 'fixture', pins);
  assert.equal(pinned.outcome, 'ACCEPTED');
  assert.deepEqual(pinned.trust, { grader: 'pinned', suite: 'pinned', tasks: 'pinned', liveApproval: 'not-needed' });
  assert.deepEqual(codes(ingestRun(record, 'fixture', { ...pins, graderDigest: ref('0') })), ['UNTRUSTED_GRADER']);
  assert.deepEqual(codes(ingestRun(record, 'fixture', { ...pins, suiteDigest: ref('0') })), ['UNTRUSTED_SUITE']);
  assert.deepEqual(codes(ingestRun(record, 'fixture', { ...pins, tasksDigest: tasksDigest(['read-and-report']) })), ['UNTRUSTED_PLAN']);

  // Through the CLI, as a controller runs it: with its pins, and with a wrong one.
  const flags = ['--grader-digest', pins.graderDigest, '--suite-digest', pins.suiteDigest, '--tasks-digest', pins.tasksDigest];
  const cli = spawnSync(process.execPath, [cliPath, 'eval', '--run', file, ...flags], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  const report = JSON.parse(cli.stdout);
  assert.equal(report.outcome, 'ACCEPTED');
  assert.equal(report.runs[0].id, id);
  assert.deepEqual(report.runs[0].trust, pinned.trust);
  assert.equal(report.promotion, 'none');
  const refused = spawnSync(process.execPath, [cliPath, 'eval', '--run', file, ...flags.slice(0, 5), tasksDigest(['read-and-report'])], { encoding: 'utf8' });
  assert.equal(refused.status, 2);
  assert.deepEqual(JSON.parse(refused.stdout).reasons.map(r => r.code), ['UNTRUSTED_PLAN']);
});
