import { git, assertCommit } from '../git.mjs';
import { loadPolicy, repoPolicyPath, sha256, validatePolicy } from '../policy.mjs';
import { loadTask } from '../task.mjs';
import { plan } from '../plan.mjs';
import { same } from './records.mjs';
import { completions, transact } from './store.mjs';

const tiers = ['structure', 'automated-check', 'test', 'docs'];
export const rank = items => [...items].sort((a, b) => tiers.indexOf(a.tier) - tiers.indexOf(b.tier) ||
  b.substantiation - a.substantiation || b.recurrence - a.recurrence || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

function changes(cwd, base, candidate) {
  assertCommit(base);
  assertCommit(candidate);
  if (git(cwd, 'merge-base', base, candidate).toString().trim() !== base) return [];
  const bytes = git(cwd, 'diff', '--name-only', '-z', '--no-renames', base, candidate, '--');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\0').slice(0, -1);
}
function assess(cwd, base, policy, observations) {
  const witnesses = [];
  const { rule, check } = observations[0];
  const next = structuredClone(policy);
  const edited = [...next.rules, next.fallback].find(entry => entry.id === rule);
  if (!edited || edited.require.includes(check) || !next.checks.some(entry => entry.id === check)) return null;
  edited.require.push(check);
  if (validatePolicy(next).length) return null;
  for (const obs of observations) {
    try {
      if (obs.base !== base) continue;
      const paths = changes(cwd, base, obs.candidate);
      if (!paths.length) continue;
      const { task } = loadTask({ cwd, taskFile: obs.taskFile, taskSha256: obs.taskSha256 });
      const before = plan({ policy, task, paths });
      const after = plan({ policy: next, task, paths });
      const ids = before.checks.map(entry => entry.id);
      if (before.violations.length || before.errors.length || after.errors.length ||
          !before.rules.some(entry => entry.id === rule) || ids.includes(check) ||
          !same(after.checks.map(entry => entry.id).sort(), [...ids, check].sort())) continue;
      witnesses.push(obs);
    } catch { /* Missing or stale trusted inputs cannot substantiate a cause. */ }
  }
  return witnesses.length >= 2 ? { next, witnesses } : null;
}
function patch(before, after) {
  const lines = text => text.replace(/\n$/, '').split('\n');
  const a = lines(before), b = lines(after);
  return `--- a/${repoPolicyPath}\n+++ b/${repoPolicyPath}\n@@ -1,${a.length} +1,${b.length} @@\n` +
    a.map(line => `-${line}\n`).join('') + (before.endsWith('\n') ? '' : '\\ No newline at end of file\n') +
    b.map(line => `+${line}\n`).join('');
}
export function revalidate(cwd, base, proposal) {
  const { policy, bytes } = loadPolicy({ cwd, base });
  const proof = assess(cwd, base, policy, proposal.witnesses);
  return proof && proposal.base === base && proposal.before === sha256(bytes) &&
    proposal.bytes === JSON.stringify(proof.next, null, 2) + '\n';
}
function analyze(cwd, entries, trustedBase) {
  const groups = new Map();
  let hasGap = false;
  for (const entry of entries) {
    if (!entry.result.public.verdicts.some(v => v.verdict === 'INCONCLUSIVE' || v.verdict === 'FAIL' || v.verdict === 'BLOCKED')) continue;
    hasGap = true;
    const obs = entry.input.observation;
    if (!obs || !entry.result.public.verdicts.some(v => v.layer === 'L1' && v.verdict === 'INCONCLUSIVE')) continue;
    const key = `${obs.base}:${obs.rule}:${obs.check}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(obs);
  }
  const ranked = [];
  for (const [key, observations] of groups) {
    const [{ base }] = observations;
    if (observations.length < 2 || (trustedBase && base !== trustedBase)) continue;
    try {
      const { policy, bytes } = loadPolicy({ cwd, base });
      const proof = assess(cwd, base, policy, observations);
      if (!proof) continue;
      const replacement = JSON.stringify(proof.next, null, 2) + '\n';
      ranked.push({ key, tier: 'automated-check', substantiation: proof.witnesses.length, recurrence: observations.length,
        proposal: { base, before: sha256(bytes), bytes: replacement, diff: patch(bytes.toString(), replacement), witnesses: proof.witnesses } });
    } catch { /* Unonboarded or uninspectable base: retain the gap without inventing a patch. */ }
  }
  const best = rank(ranked)[0];
  return best ? { status: 'proposal-ready', tier: best.tier, proposal: best.proposal, hold: 'PUBLICATION_APPROVAL_REQUIRED' } :
    hasGap ? { status: 'needs-evidence', hold: 'CAUSE_UNPROVEN' } : { status: 'no-action' };
}

export const validBatch = value => (Number.isSafeInteger(value) && value > 0) ||
  (typeof value === 'string' && /^partial-[1-9][0-9]{0,7}-[1-9][0-9]{0,7}$/.test(value));

export function learn(cwd, { manual = false, base, batch } = {}) {
  return transact(cwd, (l, state, save) => {
    const rows = completions(state);
    if (manual) {
      const from = Math.floor(rows.length / 10) * 10;
      if (from === rows.length) return [];
      const id = `partial-${from + 1}-${rows.length}`;
      const result = analyze(l.cwd, rows.slice(from), base);
      const item = { id, ...result };
      const previous = state.batches.findIndex(item => item.id === id);
      if (previous < 0) state.batches.push(item);
      else state.batches[previous] = item;
      save();
      return [view(item)];
    }
    const selected = state.batches.filter(item => batch === undefined ? typeof item.id === 'number' : item.id === batch);
    for (const item of selected) {
      if (item.status === 'due') { item.status = 'analyzed'; save(); }
      if (item.status !== 'analyzed' && !(base && ['proposal-ready', 'needs-evidence'].includes(item.status))) continue;
      const [from, to] = typeof item.id === 'number' ? [(item.id - 1) * 10, item.id * 10] :
        item.id.split('-').slice(1).map((part, i) => Number(part) - (i === 0 ? 1 : 0));
      const result = analyze(l.cwd, rows.slice(from, to), base);
      delete item.proposal;
      delete item.hold;
      delete item.tier;
      Object.assign(item, result);
      save();
    }
    return selected.map(view);
  });
}
export function view({ proposal, ...entry }) {
  return { ...entry, ...(proposal ? { contentDigest: sha256(proposal.bytes) } : {}) };
}