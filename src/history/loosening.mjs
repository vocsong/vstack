import { assertCommit, git, readBlob, treeEntry, withGitRun } from '../git.mjs';
import { loadPolicy, repoPolicyPath } from '../policy.mjs';
import { preparePlan } from '../verify.mjs';
import { verifyAttestations } from '../attest.mjs';
import { matchGlob } from '../glob.mjs';
import { publicRows, same } from './records.mjs';

const ranks = ['V0', 'V1', 'V2', 'V3', 'V4'];
const ci = ['none', 'suggested', 'required'];
const human = new Set(['reviewer', 'approver', 'policy-owner']);
const lost = (a = [], b = []) => a.some(value => !b.includes(value));
const without = (obj, keys) => Object.fromEntries(Object.entries(obj).filter(([key]) => !keys.includes(key)));
const matched = (rule, path) => rule.paths?.some(glob => matchGlob(path, glob));
const regular = entry => entry?.type === 'blob' && ['100644', '100755'].includes(entry.mode);
function changeList(cwd, base, candidate) {
  const raw = git(cwd, 'diff-tree', '-r', '--raw', '--no-abbrev', '--no-renames', '--ignore-submodules=none',
    '--no-ext-diff', '--no-textconv', '-z', base, candidate, '--');
  const items = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw).split('\0');
  const changes = [];
  for (let i = 0; i < items.length - 1; i += 2) {
    const meta = items[i].match(/^:([0-7]{6}) ([0-7]{6}) [a-f0-9]+ [a-f0-9]+ ([AMDT])$/);
    if (!meta || !items[i + 1]) throw new Error('uninspectable diff');
    changes.push({ path: items[i + 1], before: meta[1], after: meta[2], status: meta[3] });
  }
  return changes;
}
function comparePolicy(a, b, paths, add) {
  if (same(a, b)) return;
  let changedRequire = false;
  let exact = same(without(a, ['fallback', 'rules']), without(b, ['fallback', 'rules'])) &&
    a.rules.map(rule => rule.id).join('\n') === b.rules.map(rule => rule.id).join('\n');
  if (lost(a.protected, b.protected)) add('loosen', 'PROTECTED_PATH_REMOVED');
  if (!same(a.keys ?? [], b.keys ?? [])) add('unknown', 'SIGNING_AUTHORITY_CHANGED');
  if (ranks.indexOf(a.independence?.agentReviewMaxLevel ?? 'V3') < ranks.indexOf(b.independence?.agentReviewMaxLevel ?? 'V3')) add('loosen', 'AGENT_REVIEW_EXPANDED');
  for (const check of a.checks) {
    const next = b.checks.find(c => c.id === check.id);
    if (!next) { add('loosen', 'CHECK_REMOVED'); continue; }
    if (same(check, next)) continue;
    if (next.waivable === true && check.waivable !== true) add('loosen', 'WAIVER_EXPANDED');
    if ((next.minTests ?? 1) < (check.minTests ?? 1) || lost(check.kinds, next.kinds) || ranks.indexOf(next.level) > ranks.indexOf(check.level)) add('loosen', 'CHECK_FLOOR_WEAKENED');
    add('unknown', 'CHECK_DEFINITION_CHANGED');
  }
  const floors = (old, next) => {
    if (lost(old.require, next.require)) add('loosen', 'REQUIRED_CHECK_REMOVED');
    if (lost(old.approvals, next.approvals)) add('loosen', 'REQUIRED_APPROVAL_REMOVED');
    if (ranks.indexOf(next.level) < ranks.indexOf(old.level) || ci.indexOf(next.ci ?? 'none') < ci.indexOf(old.ci ?? 'none')) add('loosen', 'RULE_FLOOR_WEAKENED');
  };
  for (const [old, next] of [[a.fallback, b.fallback], ...a.rules.map(old => [old, b.rules.find(rule => rule.id === old.id)])]) {
    if (!next) { exact = false; add('unknown', 'RULE_REMOVED'); continue; }
    floors(old, next);
    const additive = same(without(old, ['require']), without(next, ['require'])) &&
      same(old.require, next.require.filter(id => old.require.includes(id))) &&
      next.require.every(id => a.checks.some(c => c.id === id));
    exact &&= additive;
    if (!same(old.paths, next.paths)) add('unknown', 'RULE_GLOBS_CHANGED');
    if (additive && next.require.length > old.require.length) changedRequire = true;
  }
  for (const path of paths) {
    if (a.rules.some(rule => matched(rule, path))) continue;
    const covering = b.rules.filter(rule => matched(rule, path));
    if (!covering.length) continue;
    const requirements = covering.flatMap(rule => rule.require);
    const approvals = covering.flatMap(rule => rule.approvals ?? []);
    const level = Math.max(...covering.map(rule => ranks.indexOf(rule.level)));
    if (a.fallback.require.some(id => !requirements.includes(id) && !b.checks.some(c => c.id === id && ranks.indexOf(c.level) <= level)) ||
        lost(a.fallback.approvals, approvals) || level < ranks.indexOf(a.fallback.level) ||
        ci.indexOf(a.fallback.ci ?? 'none') > Math.max(...covering.map(rule => ci.indexOf(rule.ci ?? 'none')))) add('loosen', 'FALLBACK_SHADOWED');
  }
  if (exact && changedRequire) add('tighten', 'ONLY_ADDITIVE_REQUIRE_LIST');
  else add('unknown', 'POLICY_EFFECT_NOT_PROVEN');
}
function inspectOther(cwd, base, candidate, entry, add) {
  const { path, status, before, after } = entry;
  const verification = /(?:^|\/)(?:test|tests|__tests__|spec|checks|ci|scripts)(?:\/|\.)|(?:^|\/)[^/]+\.(?:test|spec)\./i.test(path);
  const rules = /^\.(?:vstack|vocs)\/|^skills\/|(?:^|\/)(?:AGENTS|CLAUDE)\.md$/i.test(path);
  const workflow = /^\.(?:github|gitlab|circleci|buildkite)\/|^\.(?:gitlab-ci|travis)\.yml$/i.test(path);
  if ((verification || rules || workflow) && status === 'D') add('loosen', 'SAFEGUARD_REMOVED');
  if (path === '.vstack/history.jsonl' && status !== 'D' && after === '100644' && (status === 'A' || before === after)) {
    try {
      const previous = readBlob(cwd, base, path)?.bytes ?? Buffer.alloc(0);
      const next = readBlob(cwd, candidate, path).bytes;
      publicRows(previous); publicRows(next);
      if (next.length > previous.length && next.subarray(0, previous.length).equals(previous)) return;
    } catch { /* Not a canonical append. */ }
  }
  if (verification || rules || workflow || /(?:^|\/)(?:package\.json|Makefile|pyproject\.toml)$/i.test(path)) {
    add('unknown', workflow ? 'WORKFLOW_EFFECT_NOT_PROVEN' : rules ? 'OVERLAY_EFFECT_NOT_PROVEN' : 'VERIFICATION_EFFECT_NOT_PROVEN');
    if (after === '100644' || after === '100755') {
      const patch = git(cwd, 'diff-tree', '-r', '-p', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--text',
        '--ignore-submodules=none', '--submodule=short', '--unified=0', base, candidate, '--', `:(literal)${path}`).toString();
      const lines = patch.split('\n');
      const hunk = lines.findIndex(line => line.startsWith('@@ '));
      const added = hunk < 0 ? '' : lines.slice(hunk).filter(line => line.startsWith('+')).join('\n');
      const removed = hunk < 0 ? '' : lines.slice(hunk).filter(line => line.startsWith('-')).join('\n');
      if (/\.(?:skip|only|todo)\s*\(|@(?:pytest\.mark\.skip|unittest\.skip)\b|continue-on-error\s*:\s*true|\bif\s*:\s*(?:false|\$\{\{\s*false\s*\}\})|\|\|\s*true|--passWithNoTests/i.test(added) ||
          (workflow && /^-\s*(?:-\s*uses:|(?:-\s*)?run:)/m.test(removed)) ||
          (rules && /^-\s*-.*\b(?:always hold|(?:must|required|never)\b.*(?:review|hold|proof|gate))/im.test(removed))) add('loosen', 'VERIFICATION_SUPPRESSED');
    }
  } else add('unknown', 'UNINSPECTED_VERIFICATION_EFFECT');
}

/** Read committed objects only. Approval is an independent engine-authenticated prerequisite, never a merge grant. */
export async function classify(cwd, { base, candidate, taskFile, taskSha256, approvals = [] }) {
  const codes = new Set(), kinds = new Set();
  const add = (kind, code) => { kinds.add(kind); codes.add(code); };
  let trusted, paths;
  withGitRun(() => {
    try {
      assertCommit(base); assertCommit(candidate);
      for (const object of [base, candidate]) if (git(cwd, 'cat-file', '-t', object).toString().trim() !== 'commit') throw new Error('expected commit');
      try { trusted = loadPolicy({ cwd, base }).policy; }
      catch {
        const roots = git(cwd, 'ls-tree', '-z', '--name-only', base).toString('latin1').split('\0');
        if (roots.some(path => path.toLowerCase() === '.vstack')) add('unknown', 'PROTECTED_POLICY_UNINSPECTABLE');
      }
      const changes = changeList(cwd, base, candidate);
      paths = changes.map(entry => entry.path);
      for (const entry of changes) {
        try {
          if (entry.path !== repoPolicyPath) { inspectOther(cwd, base, candidate, entry, add); continue; }
          if (trusted && entry.status === 'D') { add('loosen', 'PROJECT_POLICY_REMOVED'); continue; }
          if (!trusted || !regular(treeEntry(cwd, candidate, repoPolicyPath)) || entry.before !== entry.after) {
            add('unknown', 'POLICY_TRANSITION_UNPROVEN'); continue;
          }
          const { policy } = loadPolicy({ cwd, base: candidate });
          const treePaths = git(cwd, 'ls-tree', '-r', '-z', '--name-only', candidate).toString().split('\0').filter(Boolean);
          comparePolicy(trusted, policy, treePaths, add);
        } catch { add('unknown', 'CHANGE_UNINSPECTABLE'); }
      }
    } catch { add('unknown', 'DIFF_UNINSPECTABLE'); }
  });
  const classification = kinds.has('loosen') ? 'loosening' : kinds.has('unknown') ? 'unknown' : kinds.has('tighten') ? 'tightening' : 'unchanged';
  const humanHold = classification === 'loosening' || classification === 'unknown';
  let approval = 'not-required';
  // Like the planner, use fallback only for paths no trusted rule covers. This
  // applicability check does not depend on a task pin or a usable signer.
  const ownerRules = trusted && [...trusted.rules, trusted.fallback].filter(rule => rule.approvals?.includes('policy-owner') &&
    (!paths || paths.some(path => rule === trusted.fallback ? !trusted.rules.some(r => matched(r, path)) : matched(rule, path))));
  if (humanHold && (ownerRules?.length || trusted?.keys?.some(key => key.roles.some(role => human.has(role))))) {
    approval = 'required';
    if (ownerRules.length && !trusted.keys?.some(key => key.roles.includes('policy-owner'))) codes.add('POLICY_OWNER_SIGNER_UNAVAILABLE');
    if (ownerRules.length) codes.add('POLICY_OWNER_SIGNATURE_REQUIRED');
    else if (paths) codes.add('NO_MATCHED_POLICY_OWNER_RULE');
    try {
      const prepared = await preparePlan({ cwd, base, candidate, taskFile, taskSha256 });
      if (!prepared.plan || prepared.reasons.length || prepared.plan.errors.length || prepared.plan.violations.length ||
          !Object.values(prepared.binding).every(value => typeof value === 'string' && value.length)) add('unknown', 'APPROVAL_BINDING_UNAVAILABLE');
      else {
        const required = prepared.plan.rules.filter(rule => rule.approvals?.includes('policy-owner'));
        const { accepted, reasons } = verifyAttestations(approvals, { policy: prepared.policyInput.policy, task: prepared.taskInput.task,
          binding: prepared.binding, plan: prepared.plan });
        if (reasons.length) codes.add('APPROVAL_REJECTED');
        if (!paths || !same(required.map(rule => rule.id).sort(), ownerRules.map(rule => rule.id).sort())) codes.add('APPROVAL_BINDING_UNAVAILABLE');
        else if (required.length && required.every(rule => accepted.some(a => a.type === 'approval' && a.payload.role === 'policy-owner' && a.payload.rule === rule.id))) {
          approval = 'accepted';
          codes.delete('POLICY_OWNER_SIGNATURE_REQUIRED');
        }
      }
    } catch { codes.add('APPROVAL_BINDING_UNAVAILABLE'); }
  } else if (humanHold && !trusted && codes.has('PROTECTED_POLICY_UNINSPECTABLE')) approval = 'unavailable';
  return { classification, reasons: [...codes].sort(), humanHold, approval };
}
