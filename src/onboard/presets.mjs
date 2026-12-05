import { validatePolicy } from '../policy.mjs';

export const PRESETS = Object.freeze(['light', 'standard', 'strict']);

const levelRank = { V0: 0, V1: 1, V2: 2, V3: 3, V4: 4 };
const attestedByKind = {
  build: { level: 'V1', procedure: 'Build the affected deliverable from the pinned source.' },
  lint: { level: 'V1', procedure: 'Run the project lint rules on the affected surface.' },
  types: { level: 'V1', procedure: 'Check types or static contracts on the affected surface.' },
  unit: { level: 'V1', procedure: 'Run unit tests covering the changed behavior.' },
  regression: { level: 'V1', procedure: 'Run regression tests guarding the changed behavior.' },
  integration: { level: 'V2', procedure: 'Run affected subsystem integration tests.' },
  contract: { level: 'V2', procedure: 'Check boundary compatibility for consumers.' },
  negative: { level: 'V2', procedure: 'Exercise invalid inputs and rejected operations.' },
  security: { level: 'V3', procedure: 'Verify effective security controls at the impacted boundary.' },
  resilience: { level: 'V3', procedure: 'Exercise failure, recovery, and degraded behavior.' },
  formal: { level: 'V4', procedure: 'Recheck project-specific invariants and record the proof.' },
  fault: { level: 'V4', procedure: 'Run targeted fault-injection checks.' },
  release: { level: 'V4', procedure: 'Verify release prerequisites on the controlled runner.' },
};

/**
 * Build the minimal list of undiscoverable onboarding decisions.
 * Question 1 ALWAYS offers the light / standard / strict preset with discovery's recommendation first (OB-14).
 */
export function grillQuestions(discovery) {
  const rec = PRESETS.includes(discovery.recommendedPreset) ? discovery.recommendedPreset : 'standard';
  const orderedPresets = [rec, ...PRESETS.filter(p => p !== rec)];
  const presetLabels = {
    light: 'light — V0/V1 checks only, minimal rules, CI-independent by default',
    standard: 'standard — V1/V2/V3 risk rules with attested higher-level controls and suggested CI on risky paths',
    strict: 'strict — V1–V4 risk rules with policy-owner approvals, required CI on risky paths, and human merge holds',
  };
  return [
    {
      id: 'preset',
      question: 'Which verification preset fits this repository?',
      recommended: rec,
      options: orderedPresets.map(id => ({ id, label: id === rec ? `${presetLabels[id]} (Recommended)` : presetLabels[id] })),
      rationale: `Recommended "${rec}" based on discovered languages (${discovery.languages.join(', ') || 'none'}) and risky areas (${discovery.riskyAreas.map(a => a.id).join(', ') || 'none'}).`,
    },
    {
      id: 'mergePolicy',
      question: 'Should verified PRs auto-merge or always hold for a human?',
      recommended: 'hold',
      options: [
        { id: 'hold', label: 'hold — require human merge after verification and review (Recommended)' },
        { id: 'auto', label: 'auto — squash-merge automatically when independent verification, review, and required CI pass' },
      ],
      rationale: 'Holding for a human is the safe starting point until the team trusts the check policy.',
    },
    {
      id: 'hostedCi',
      question: 'When should hosted CI run on pull requests / branches?',
      recommended: rec === 'light' ? 'none' : rec === 'strict' ? 'required' : 'suggested',
      options: [
        { id: 'none', label: 'none — local + controller verification only; release gate runs in CI' },
        { id: 'suggested', label: 'suggested — on-demand CI advice for risky/delivery paths, plus post-merge and release gate' },
        { id: 'required', label: 'required — require hosted CI advice on risky paths as well as release gate' },
      ],
      rationale: 'Decision 13 keeps verification CI-independent by default, using on-demand CI only where policy asks for it.',
    },
    {
      id: 'installWorkflow',
      question: 'Generate the GitHub Actions workflow (on-demand fast/full, post-merge full, release gate)?',
      recommended: true,
      options: [
        { id: true, label: 'yes — write .github/workflows/vstack.yml (Recommended)' },
        { id: false, label: 'no — skip generating a GitHub Actions workflow' },
      ],
      rationale: 'Provides the release gate and post-merge backstop without adding an automatic pull_request gate.',
    },
  ];
}

/** Accept every recommended answer for unattended --defaults onboarding and record each default taken (OB-04). */
export function defaultsFor(discovery, overrides = {}) {
  const effectiveDiscovery = overrides.preset && PRESETS.includes(overrides.preset)
    ? { ...discovery, recommendedPreset: overrides.preset }
    : discovery;
  const questions = grillQuestions(effectiveDiscovery);
  const answers = {};
  const defaultsTaken = [];
  for (const q of questions) {
    const overridden = Object.hasOwn(overrides, q.id) && overrides[q.id] !== undefined;
    const value = overridden ? overrides[q.id] : q.recommended;
    answers[q.id] = value;
    defaultsTaken.push({
      id: q.id,
      question: q.question,
      value,
      source: overridden ? 'override' : 'default',
      rationale: q.rationale,
    });
  }
  return { answers, defaultsTaken };
}

/** Build a schema-valid v2 project policy with distinct light / standard / strict risk escalation. */
export function buildPolicy(discovery, answers) {
  const preset = PRESETS.includes(answers.preset) ? answers.preset : 'standard';
  const ci = ['none', 'suggested', 'required'].includes(answers.hostedCi) ? answers.hostedCi : 'none';
  const checks = structuredClone(discovery.checks ?? []);
  const checkIds = checks.map(c => c.id);

  const coveredKinds = new Set(checks.flatMap(c => c.kinds));
  const v1Mandatory = ['build', 'lint', 'types', 'unit', 'regression'];
  const hasFullV1 = v1Mandatory.every(k => coveredKinds.has(k));
  const defaultLevel = preset === 'light' || !hasFullV1 ? 'V0' : 'V1';

  for (const check of checks) {
    check.level = defaultLevel;
  }

  const rules = [
    {
      id: 'docs',
      paths: ['docs/**/*.md', '*.md'],
      level: 'V0',
      require: [],
      ci: 'none',
      description: 'Non-executable documentation changes',
      rationale: 'Review prose without forcing unrelated build checks unless required.',
    },
  ];

  if (preset !== 'light') {
    rules.push(
      {
        id: 'verification-policy',
        paths: ['.vstack/**'],
        level: preset === 'strict' ? 'V3' : 'V2',
        require: checkIds,
        ...(preset === 'strict' ? { approvals: ['policy-owner'] } : {}),
        ci: preset === 'strict' ? 'required' : ci,
        description: 'Verification policy and playbook overlay',
        rationale: 'Protect changes to the project verification policy and rules.',
      },
      {
        id: 'delivery',
        paths: ['.github/workflows/**', '.github/actions/**'],
        level: 'V2',
        require: checkIds,
        ci: ci === 'none' ? 'suggested' : ci,
        description: 'CI and delivery workflows',
        rationale: 'Workflow changes warrant hosted CI verification.',
      },
    );

    if (preset === 'strict') {
      rules.push({
        id: 'agent-instructions',
        paths: ['AGENTS.md', 'CLAUDE.md', '.claude/**', '.pi/**', '.mcp.json'],
        level: 'V3',
        require: checkIds,
        approvals: ['policy-owner'],
        ci: 'required',
        description: 'Agent instructions and harness configuration',
        rationale: 'Require independent review and policy-owner approval for agent instruction changes.',
      });
    }

    const pathMap = {
      auth: ['**/{auth,authentication,authorization,permission,permissions,credentials,crypto}/**'],
      migrations: ['**/{migrations,migrate}/**'],
      critical: ['**/{sandbox,isolation,payments,safety-critical}/**'],
    };
    for (const area of discovery.riskyAreas ?? []) {
      const paths = pathMap[area.id];
      if (!paths) continue;
      const areaLevel = preset === 'strict' ? area.level : (area.level === 'V4' ? 'V3' : area.level);
      rules.push({
        id: area.id,
        paths,
        level: areaLevel,
        require: checkIds,
        ...(preset === 'strict' ? { approvals: ['policy-owner'] } : {}),
        ci: preset === 'strict' ? 'required' : (area.ci ?? ci),
        description: `Risky area: ${area.id}`,
        rationale: `Escalate ${area.id} paths to ${areaLevel} with ${preset === 'strict' ? 'required' : (area.ci ?? ci)} hosted CI advice.`,
      });
    }
  } else {
    rules.push({
      id: 'verification-policy',
      paths: ['.vstack/**'],
      level: defaultLevel,
      require: checkIds,
      ci: 'none',
      description: 'Verification policy and playbook overlay',
      rationale: 'Run discovered checks when updating project verification settings.',
    });
  }

  // Add attested checks for any mandatory kinds required by higher-level rules (V1-V4) not covered by runnable checks.
  const maxRuleRank = Math.max(levelRank[defaultLevel], ...rules.map(r => levelRank[r.level]));
  for (const [kind, spec] of Object.entries(attestedByKind)) {
    if (levelRank[spec.level] <= maxRuleRank && !coveredKinds.has(kind)) {
      checks.push({
        id: `attested.${kind}`,
        kinds: [kind],
        level: spec.level,
        source: 'attested',
        attestedBy: ['runner'],
        procedure: spec.procedure,
        description: `Attested ${kind} control for ${spec.level} rules.`,
        rationale: 'Replace with a runnable check or supply signed runner evidence when a higher-level rule applies.',
      });
    }
  }

  const policy = {
    version: 2,
    protected: [],
    rules,
    fallback: {
      id: 'default',
      level: defaultLevel,
      require: checkIds,
      ci: 'none',
      description: 'Default verification rule for repository changes',
      rationale: 'Run discovered project verification checks on every code change.',
    },
    checks,
    keys: [],
  };

  const errors = validatePolicy(policy);
  if (errors.length) {
    throw new Error(`Generated policy failed validation: ${errors.map(e => e.detail).join('; ')}`);
  }
  return policy;
}
