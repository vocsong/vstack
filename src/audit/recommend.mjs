import schema from '../../schemas/observation.schema.json' with { type: 'json' };
import { validateShape } from '../policy.mjs';
import { validateControl } from '../controls/registry.mjs';

const kindRank = { structure: 0, check: 1, test: 2, text: 3 };
const riskRank = { V0: 0, V1: 1, V2: 2, V3: 3, V4: 4 };
const mechanismLayer = {
  structure: 'codebase-shape', 'static-rule': 'static-analysis', ratchet: 'static-analysis', test: 'testing',
  'runtime-check': 'runtime-verification', formal: 'formal-methods', instruction: 'judgment-evaluation',
};
const activation = 'Protected review only: land the record under .vstack/controls/ through a reviewed change. ' +
  'vstack never approves or activates a control, and agent text or a self-issued attestation cannot.';

/** Gap rules over an audit. Each is deterministic: same audit, same list. */
function gaps(audit) {
  const out = [];
  const add = r => out.push({ advisory: true, ...r });
  const layer = id => audit.layers.find(l => l.id === id);
  const policyPath = audit.policy.path;
  if (!audit.policy.present) {
    add({ id: 'R-ONBOARD', kind: 'check', title: 'Add a machine-checked project policy',
      rationale: audit.policy.vstackEntry ?
        'A .vstack entry exists without .vstack/policy.json, so plan, verify and gate block with INVALID_POLICY.' :
        'No .vstack/policy.json: verification falls back to the advisory starter and nothing is protected.',
      affectedPaths: [policyPath], effort: 'small', expectedBenefit: 'Exact-candidate verification with owner-approved checks.',
      verificationPlan: ['vstack onboard --workspace <repo> --questions', 'vstack plan on the onboarding commit exits 0'], basis: ['policy.present'] });
  } else if (!audit.policy.valid) {
    add({ id: 'R-POLICY-INVALID', kind: 'check', title: 'Repair the project policy',
      rationale: `The policy fails validation (${audit.policy.errors.length} problem(s)); every verify run blocks.`,
      affectedPaths: [policyPath], effort: 'small', expectedBenefit: 'Verification runs instead of blocking.',
      verificationPlan: ['vstack plan exits 0 with the repaired policy'], basis: ['policy.errors'] });
  } else if (!audit.policy.protected.some(glob => glob === '.vstack/**' || glob === '**')) {
    add({ id: 'R-PROTECT-CONTROLS', kind: 'check', title: 'Protect .vstack/** in the policy',
      rationale: 'Controls, ratchet baselines and the policy itself live under .vstack/; a candidate must not edit its own acceptance criteria.',
      affectedPaths: [policyPath], effort: 'small', expectedBenefit: 'Candidate edits to controls or baselines become policy violations.',
      verificationPlan: ['a candidate touching .vstack/controls/ is reported as a policy violation by vstack plan'], basis: ['policy.protected'] });
  }
  const policyChecks = kinds => audit.policy.checks.some(c => c.kinds.some(k => kinds.includes(k)));
  const staticScripts = audit.scripts.filter(s => /^(?:lint|typecheck|types)(?::|$)/.test(s.name));
  if (audit.policy.valid && staticScripts.length && !policyChecks(['lint', 'types'])) {
    add({ id: 'R-WIRE-STATIC', kind: 'check', title: 'Run the existing lint or type check from the policy',
      rationale: `package.json declares ${staticScripts.map(s => s.name).join(', ')} but no policy check of kind lint or types runs it.`,
      affectedPaths: ['package.json', policyPath], effort: 'small', expectedBenefit: 'Static errors fail verification before review.',
      verificationPlan: ['seed one lint error on a branch and confirm vstack verify fails on it'], basis: ['scripts', 'policy.checks'] });
  } else if (layer('static-analysis').status === 'absent') {
    add({ id: 'R-ADD-STATIC', kind: 'check', title: 'Add a static check (type check or lint)',
      rationale: 'No linter, type checker or policy check of kind lint, types or security was found.',
      affectedPaths: [policyPath], effort: 'medium', expectedBenefit: 'Rejects invalid changes without executing them.',
      verificationPlan: ['positive and negative fixture for the first rule', 'wire it as a V0 policy check'], basis: ['layers.static-analysis'] });
  }
  if (audit.tests.files && audit.policy.valid && !policyChecks(['unit', 'regression', 'integration'])) {
    add({ id: 'R-WIRE-TESTS', kind: 'test', title: 'Run the existing tests from the policy with a parsed report',
      rationale: `${audit.tests.files} test files exist but no policy check runs them.`,
      affectedPaths: [policyPath], effort: 'small', expectedBenefit: 'Test counts are verified, so a skipped or empty suite cannot pass.',
      verificationPlan: ['vstack verify reports non-zero test counts for the check'], basis: ['tests.files', 'policy.checks'] });
  } else if (!audit.tests.files && layer('testing').status === 'absent') {
    add({ id: 'R-ADD-TESTS', kind: 'test', title: 'Add a first regression test',
      rationale: 'No test files or test checks were found.',
      affectedPaths: [], effort: 'medium', expectedBenefit: 'Behavioural regressions are caught before merge.',
      verificationPlan: ['the test fails on a seeded defect and passes on the fix (vstack replay)'], basis: ['tests.files'] });
  }
  if (audit.controls.errors.length || audit.ratchets.errors.length) {
    add({ id: 'R-FIX-REGISTRY', kind: 'check', title: 'Repair invalid control or ratchet records',
      rationale: `${audit.controls.errors.length + audit.ratchets.errors.length} record(s) under .vstack/ fail validation and are ignored.`,
      affectedPaths: ['.vstack/controls/**', '.vstack/ratchets/**'], effort: 'small', expectedBenefit: 'Every recorded control is counted.',
      verificationPlan: ['vstack audit reports no control or ratchet errors'], basis: ['controls.errors', 'ratchets.errors'] });
  }
  if (!audit.instructions.length && !audit.overlay.files.length) {
    add({ id: 'R-INSTRUCTIONS', kind: 'text', title: 'Write down the conventions agents must follow',
      rationale: 'No AGENTS.md, CLAUDE.md or playbook overlay was found. Prefer a check where one is possible; text is the last resort.',
      affectedPaths: ['AGENTS.md'], effort: 'small', expectedBenefit: 'Repeatable workflows (VM1).',
      verificationPlan: ['review'], basis: ['instructions', 'overlay'] });
  }
  return out.sort((a, b) => kindRank[a.kind] - kindRank[b.kind] || (a.id < b.id ? -1 : 1));
}

function proposalFor(invariant, group, audit) {
  const sorted = [...group].sort((a, b) => a.id < b.id ? -1 : 1);
  const mechanisms = sorted.map(o => o.mechanism).filter(Boolean);
  const counts = new Map(mechanisms.map(m => [m, mechanisms.filter(x => x === m).length]));
  const mechanism = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0];
  const enforceable = sorted.some(o => o.enforceable);
  const layer = mechanism ? mechanismLayer[mechanism] : enforceable ? 'testing' : 'judgment-evaluation';
  const reproRefs = [...new Set(sorted.map(o => o.evidenceRef))].sort();
  const control = {
    schemaVersion: 1,
    id: `C-${invariant.toUpperCase()}`,
    version: 1,
    layer,
    intent: sorted[0].intent,
    scope: {
      paths: [...new Set(sorted.flatMap(o => o.paths))].sort(),
      risk: sorted.map(o => o.risk).sort((a, b) => riskRank[b] - riskRank[a])[0],
    },
    enforcement: { adapter: enforceable && mechanism !== 'instruction' ? 'pending' : 'instruction' },
    // The earliest reproduction becomes the negative fixture: the control must reject it.
    evidence: { reproRefs, negativeFixtureRef: sorted[0].evidenceRef },
    ownerRole: 'repository-maintainer',
    ...(audit.policy.sha256 ? { policyRef: `sha256:${audit.policy.sha256}` } : {}),
    state: 'proposed',
    provenance: { proposedBy: 'vstack-recommend', observations: sorted.map(o => o.id) },
  };
  const severities = [...new Set(sorted.map(o => o.severity))].sort();
  return {
    advisory: true,
    invariant,
    occurrences: sorted.length,
    rootCauses: [...new Set(sorted.map(o => o.rootCause))].sort(),
    severities,
    distinctIntents: new Set(sorted.map(o => o.intent)).size,
    control,
    rationale: `${sorted.length} observations of ${invariant}; ${enforceable ? 'enforceable, so propose a check before any text' : 'not yet enforceable, so keep the rule and design a judgment evaluation'}.`,
    verificationPlan: enforceable ? [
      'reproduce the original failure on a pinned revision (negative fixture fails the control)',
      'record a positive fixture that passes',
      'prove both against the trusted base with vstack controls prove or vstack replay',
      'land the record through protected review; only then may it be approved',
    ] : ['keep or refine the instruction', 'define a held-out evaluation suite and record runs as eval-run records'],
    activation,
  };
}

/**
 * Deterministic recommendations from an audit and optional observations (spec sections 2 and 4).
 * Every proposal is a control record in state `proposed`; nothing here can approve one.
 */
export function recommend({ audit, observations = [], minOccurrences = 2 }) {
  const reasons = [];
  const byId = new Map();
  for (const { record, where } of observations) {
    const errors = validateShape(record, schema, 'observation', { legacyVersion: false });
    if (errors.length) { reasons.push(...errors.map(e => ({ ...e, detail: `${where}: ${e.detail}` }))); continue; }
    const prior = byId.get(record.id);
    if (prior && JSON.stringify(prior) !== JSON.stringify(record)) {
      reasons.push({ code: 'INVALID_OBSERVATION', detail: `${where}: observation ${record.id} conflicts with an earlier record of the same id` });
    } else if (prior) {
      reasons.push({ code: 'DUPLICATE_OBSERVATION', detail: `${where}: observation ${record.id} counted once` });
    } else byId.set(record.id, record);
  }
  const groups = new Map();
  for (const record of byId.values()) groups.set(record.invariant, [...(groups.get(record.invariant) ?? []), record]);
  const existing = new Map(audit.controls.records.map(r => [r.id, r]));
  const proposals = [], observed = [], linked = [];
  for (const invariant of [...groups.keys()].sort()) {
    const group = groups.get(invariant);
    const ids = group.map(o => o.id).sort();
    const controlId = `C-${invariant.toUpperCase()}`;
    if (existing.has(controlId)) {
      linked.push({ invariant, control: controlId, state: existing.get(controlId).state, observations: ids });
    } else if (group.length >= minOccurrences) {
      const proposal = proposalFor(invariant, group, audit);
      const problems = validateControl(proposal.control);
      if (problems.length) reasons.push(...problems.map(p => ({ ...p, code: 'INTERNAL_ERROR' })));
      else proposals.push(proposal);
    } else observed.push({ invariant, occurrences: group.length, observations: ids, note: `needs ${minOccurrences} occurrences or owner triage before a proposal` });
  }
  return {
    schemaVersion: 1,
    kind: 'recommend',
    advisory: true,
    source: 'deterministic',
    revision: audit.revision,
    auditDigest: audit.digest,
    minOccurrences,
    recommendations: gaps(audit),
    proposals,
    linked,
    observed,
    reasons,
  };
}
