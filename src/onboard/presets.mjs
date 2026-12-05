import { validatePolicy } from '../policy.mjs';

export const PRESETS = Object.freeze(['light', 'standard', 'strict']);

/**
 * Build the minimal list of undiscoverable onboarding decisions.
 * Question 1 ALWAYS offers the light / standard / strict preset with discovery's recommendation first (OB-14).
 */
export function grillQuestions(discovery) {
  const rec = PRESETS.includes(discovery.recommendedPreset) ? discovery.recommendedPreset : 'standard';
  const orderedPresets = [rec, ...PRESETS.filter(p => p !== rec)];
  const presetLabels = {
    light: 'light — V0/V1 checks, advisory local workflow, hold PRs by default',
    standard: 'standard — V1 default with V2/V3 risk rules, pre-push hook, on-demand + release CI',
    strict: 'strict — V1+ with policy-owner approvals on risky/policy paths and human merge holds',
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
      recommended: rec === 'strict' ? 'hold' : 'hold',
      options: [
        { id: 'hold', label: 'hold — require human merge after verification and review (Recommended)' },
        { id: 'auto', label: 'auto — squash-merge automatically when independent verification, review, and required CI pass' },
      ],
      rationale: 'Holding for a human is the safe starting point until the team trusts the check policy.',
    },
    {
      id: 'hostedCi',
      question: 'When should hosted CI run on pull requests / branches?',
      recommended: rec === 'light' ? 'none' : 'suggested',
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
  const questions = grillQuestions(discovery);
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

/** Build a schema-valid v2 project policy from discovered checks and onboarding answers. */
export function buildPolicy(discovery, answers) {
  const preset = PRESETS.includes(answers.preset) ? answers.preset : 'standard';
  const ci = ['none', 'suggested', 'required'].includes(answers.hostedCi) ? answers.hostedCi : 'none';
  const checks = structuredClone(discovery.checks ?? []);
  const checkIds = checks.map(c => c.id);

  // Determine whether discovered checks cover V1 mandatory kinds (build, lint, types, unit, regression).
  const coveredKinds = new Set(checks.flatMap(c => c.kinds));
  const v1Mandatory = ['build', 'lint', 'types', 'unit', 'regression'];
  const hasFullV1 = v1Mandatory.every(k => coveredKinds.has(k));
  const defaultLevel = preset === 'light' || !hasFullV1 ? 'V0' : 'V1';

  // Ensure every discovered check's level does not exceed defaultLevel when running V0, so planning selects it cleanly.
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
    {
      id: 'verification-policy',
      paths: ['.vstack/**'],
      level: defaultLevel,
      require: checkIds,
      ...(preset === 'strict' ? { approvals: ['policy-owner'] } : {}),
      ci,
      description: 'Verification policy and playbook overlay',
      rationale: 'Protect changes to the project verification policy and rules.',
    },
    {
      id: 'delivery',
      paths: ['.github/workflows/**', '.github/actions/**'],
      level: defaultLevel,
      require: checkIds,
      ci: ci === 'none' ? 'suggested' : ci,
      description: 'CI and delivery workflows',
      rationale: 'Workflow changes warrant hosted CI verification.',
    },
  ];

  for (const area of discovery.riskyAreas ?? []) {
    const pathMap = {
      auth: ['**/{auth,authentication,authorization,permission,permissions,credentials,crypto}/**'],
      migrations: ['**/{migrations,migrate}/**'],
      critical: ['**/{sandbox,isolation,payments,safety-critical}/**'],
    };
    const paths = pathMap[area.id];
    if (!paths) continue;
    rules.push({
      id: area.id,
      paths,
      level: defaultLevel,
      require: checkIds,
      ...(preset === 'strict' ? { approvals: ['policy-owner'] } : {}),
      ci: area.ci ?? ci,
      description: `Risky area: ${area.id}`,
      rationale: `Require all discovered checks and ${area.ci ?? ci} hosted CI advice for ${area.id} paths.`,
    });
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
