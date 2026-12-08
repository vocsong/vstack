import schema from '../../schemas/eval-run.schema.json' with { type: 'json' };
import { canonicalJSON } from '../attest.mjs';
import { sha256, validateShape } from '../policy.mjs';

/** Digest of a plan's task list, order-free, for a trusted --tasks-digest pin. */
export const tasksDigest = tasks => `sha256:${sha256(canonicalJSON([...tasks].sort()))}`;

/** The pin each variable kind is allowed to change; every other pin must match (spec section 5). */
export const variablePins = Object.freeze({
  'context-profile': 'contextProfile', skill: 'skillRevision', rule: 'ruleRevision',
  control: 'controlRevision', model: 'modelRoute', harness: 'harness',
});
const statuses = ['passed', 'failed', 'blocked', 'unsupported'];
const usageKeys = Object.keys(schema.properties.trials.items.properties.usage.properties);

function usageSummary(trials) {
  return Object.fromEntries(usageKeys.map(key => {
    const values = trials.map(t => t.usage?.[key]).filter(v => v !== undefined).sort((a, b) => a - b);
    if (!values.length) return [key, { measured: 0, unavailable: trials.length }];
    const mid = values.length >> 1;
    const median = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
    return [key, { measured: values.length, unavailable: trials.length - values.length, min: values[0], median, max: values.at(-1) }];
  }));
}

function profileSummary(profile, trials, threshold) {
  const counts = Object.fromEntries(statuses.map(s => [s, trials.filter(t => t.status === s).length]));
  const graded = counts.passed + counts.failed;
  // Correct completed tasks over attempted ones (spec section 5): a blocked or unsupported trial
  // counts against the rate, so dropping hard cases cannot lift it.
  const passRate = trials.length ? counts.passed / trials.length : null;
  const gradedPassRate = graded ? counts.passed / graded : null;
  const categories = [...new Set(trials.filter(t => t.status !== 'passed' && t.category).map(t => t.category))].sort()
    .map(category => ({ category, trials: trials.filter(t => t.category === category && t.status !== 'passed').length }));
  return {
    id: profile.id, role: profile.role, attempted: trials.length, ...counts, graded, passRate, gradedPassRate,
    meetsThreshold: passRate === null ? null : passRate >= threshold,
    failureCategories: categories,
    usage: usageSummary(trials),
  };
}

/** Validate one run and check that it is a fair, pinned, independently graded comparison. */
export function ingestRun(run, where = 'run', pins = {}) {
  const reasons = [];
  const block = (code, detail) => reasons.push({ code, detail: `${where}: ${detail}` });
  const shape = validateShape(run, schema, 'eval-run', { legacyVersion: false });
  if (shape.length) return { id: run?.id ?? null, outcome: 'BLOCKED', reasons: shape.map(e => ({ ...e, detail: `${where}: ${e.detail}` })) };

  const profiles = new Map();
  for (const profile of run.profiles) {
    if (profiles.has(profile.id)) block('INVALID_EVAL_RUN', `duplicate profile ${profile.id}`);
    profiles.set(profile.id, profile);
  }
  const roles = run.profiles.map(p => p.role);
  if (new Set(roles).size !== roles.length) block('INVALID_EVAL_RUN', 'each role appears at most once');
  const baseline = run.profiles.find(p => p.role === 'baseline');
  const candidate = run.profiles.find(p => p.role === 'candidate');
  if (!baseline) block('INVALID_EVAL_RUN', 'a run needs a baseline profile');
  if (baseline && candidate) {
    const allowed = variablePins[run.variable.kind];
    const differing = Object.keys(baseline.pins).filter(key => baseline.pins[key] !== candidate.pins[key]).sort();
    const confounded = differing.filter(key => key !== allowed);
    if (confounded.length) block('CONFOUNDED_COMPARISON', `profiles also differ in ${confounded.join(', ')}; vary only ${allowed} for a ${run.variable.kind} run`);
    if (!differing.includes(allowed)) block('NO_VARIABLE_CHANGE', `profiles have the same ${allowed}`);
  }
  if (!run.grader.independent) block('GRADER_NOT_INDEPENDENT', 'correctness must be graded independently of the agent under test');
  // The record declares its own grader and suite. Only a pin from the trusted caller makes them
  // facts, so a record that swaps in another grader cannot grade itself (VS-T07).
  if (pins.graderDigest !== undefined && run.grader.digest !== pins.graderDigest) block('UNTRUSTED_GRADER', 'grader digest does not match the trusted pin');
  if (pins.suiteDigest !== undefined && run.suite.digest !== pins.suiteDigest) block('UNTRUSTED_SUITE', 'suite digest does not match the trusted pin');
  const planDigest = tasksDigest(run.plan.tasks);
  if (pins.tasksDigest !== undefined && planDigest !== pins.tasksDigest) block('UNTRUSTED_PLAN', 'planned tasks do not match the trusted pin');
  const trust = { grader: pins.graderDigest === undefined ? 'declared' : 'pinned', suite: pins.suiteDigest === undefined ? 'declared' : 'pinned',
    tasks: pins.tasksDigest === undefined ? 'declared' : 'pinned', liveApproval: run.live.calls ? 'declared' : 'not-needed' };
  if (run.live.calls && (!run.live.route || !run.live.approvalRef || !run.live.budget)) {
    block('UNAUTHORIZED_LIVE_RUN', 'live calls need an explicit route, an approval reference and a budget set before the run');
  }

  const seen = new Set();
  const byProfile = new Map(run.profiles.map(p => [p.id, []]));
  for (const [i, trial] of run.trials.entries()) {
    if (!profiles.has(trial.profile)) { block('INVALID_EVAL_RUN', `trials[${i}]: unknown profile ${trial.profile}`); continue; }
    const key = `${trial.task}\0${trial.profile}\0${trial.trial}`;
    if (seen.has(key)) block('DUPLICATE_TRIAL', `trials[${i}]: ${trial.task} trial ${trial.trial} for ${trial.profile} is recorded twice`);
    else { seen.add(key); byProfile.get(trial.profile).push(trial); }
    if (trial.trial > run.plan.trialsPerTask) block('INVALID_EVAL_RUN', `trials[${i}]: trial ${trial.trial} exceeds the planned ${run.plan.trialsPerTask}`);
  }
  const tasksOf = id => [...new Set(byProfile.get(id).map(t => t.task))].sort();
  const planned = [...run.plan.tasks].sort();
  for (const profile of run.profiles) {
    const tasks = tasksOf(profile.id);
    const missing = planned.filter(t => !tasks.includes(t)), extra = tasks.filter(t => !planned.includes(t));
    if (missing.length) block('INCOMPLETE_RUN', `${profile.id} did not run planned tasks ${missing.join(', ')}`);
    if (extra.length) block('UNPLANNED_TASK', `${profile.id} ran tasks outside the plan: ${extra.join(', ')}`);
    for (const task of tasks) {
      const n = byProfile.get(profile.id).filter(t => t.task === task).length;
      if (n !== run.plan.trialsPerTask) block('INCOMPLETE_RUN', `${profile.id} has ${n} of ${run.plan.trialsPerTask} trials for ${task}; record failed or blocked trials, do not drop them`);
    }
  }
  if (baseline && candidate && tasksOf(baseline.id).join('\0') !== tasksOf(candidate.id).join('\0')) {
    block('UNMATCHED_TASKS', 'baseline and candidate must run the same tasks');
  }

  const summaries = run.profiles.map(p => profileSummary(p, byProfile.get(p.id), run.plan.successThreshold));
  const rate = id => summaries.find(s => s.id === id)?.passRate ?? null;
  const comparison = baseline && candidate ? {
    variable: run.variable,
    pin: variablePins[run.variable.kind],
    baseline: baseline.id,
    candidate: candidate.id,
    passRateDelta: rate(baseline.id) === null || rate(candidate.id) === null ? null : rate(candidate.id) - rate(baseline.id),
    perTask: tasksOf(baseline.id).map(task => ({
      task,
      baseline: Object.fromEntries(statuses.map(s => [s, byProfile.get(baseline.id).filter(t => t.task === task && t.status === s).length])),
      candidate: Object.fromEntries(statuses.map(s => [s, byProfile.get(candidate.id).filter(t => t.task === task && t.status === s).length])),
    })),
  } : null;
  return {
    id: run.id,
    outcome: reasons.length ? 'BLOCKED' : 'ACCEPTED',
    suite: run.suite,
    variable: run.variable,
    grader: run.grader,
    environment: run.environment,
    producer: run.producer,
    live: run.live,
    plan: { ...run.plan, tasksDigest: planDigest },
    trust,
    profiles: summaries,
    comparison,
    reasons,
  };
}

/**
 * Ingest one or more runs. Runs are never pooled: each keeps its own variable under test, so a
 * context-profile effect and a skill effect cannot be counted together, and nothing is promoted.
 * `pins` holds trusted `graderDigest` and `suiteDigest` values from the caller, when it has them.
 */
export function ingestRuns(inputs, pins = {}) {
  const reasons = [];
  const ids = new Set();
  const runs = inputs.map(({ record, where, sha256 }) => {
    const result = ingestRun(record, where, pins);
    if (result.id !== null && ids.has(result.id)) {
      result.reasons.push({ code: 'DUPLICATE_RUN', detail: `${where}: run ${result.id} was already ingested; it is counted once` });
      result.outcome = 'BLOCKED';
    }
    if (result.id !== null) ids.add(result.id);
    reasons.push(...result.reasons);
    return { sha256, ...result };
  });
  return {
    schemaVersion: 1,
    kind: 'eval',
    advisory: true,
    outcome: runs.every(r => r.outcome === 'ACCEPTED') ? 'ACCEPTED' : 'BLOCKED',
    promotion: 'none',
    note: 'A comparison is evidence for the evaluated setting only. Adopting a profile, skill or control is a separate protected decision.',
    runs,
    reasons,
  };
}
