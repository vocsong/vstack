import { canonicalJSON } from '../attest.mjs';
import { repoPolicyPath, sha256, validatePolicy } from '../policy.mjs';
import { readControls } from '../controls/registry.mjs';
import { readBaselines } from '../ratchet/baseline.mjs';
import { openTree } from './tree.mjs';

/**
 * Engineering layers (spec section 1, amendment A02). Only three map onto verification layers;
 * the rest have no L number.
 */
export const engineeringLayers = Object.freeze([
  { id: 'codebase-shape', verification: [] },
  { id: 'static-analysis', verification: ['L0'] },
  { id: 'testing', verification: ['L1', 'L2'] },
  { id: 'formal-methods', verification: ['L3'] },
  { id: 'runtime-verification', verification: [] },
  { id: 'feedback-loop', verification: [] },
  { id: 'judgment-evaluation', verification: [] },
]);

const languageMarkers = [
  ['node', /^(?:package\.json|deno\.jsonc?)$/],
  ['typescript', /^tsconfig(?:\.[^/]+)?\.json$/],
  ['python', /^(?:pyproject\.toml|setup\.py|setup\.cfg|requirements[^/]*\.txt|pytest\.ini|Pipfile)$/],
  ['go', /^go\.mod$/],
  ['rust', /^Cargo\.toml$/],
  ['java', /^(?:pom\.xml|build\.gradle(?:\.kts)?)$/],
  ['dotnet', /\.(?:csproj|fsproj|sln)$/],
  ['ruby', /^Gemfile$/],
];
const staticConfigs = /(?:^|\/)(?:\.eslintrc(?:\.[a-z]+)?|eslint\.config\.[cm]?[jt]s|\.oxlintrc\.json|biome\.jsonc?|\.prettierrc(?:\.[a-z]+)?|ruff\.toml|\.ruff\.toml|mypy\.ini|\.flake8|\.golangci\.ya?ml|clippy\.toml|\.semgrep\.ya?ml|\.semgrep\/[^/]+\.ya?ml|dependency-cruiser\.c?js|\.dependency-cruiser\.c?js)$/;
const testPath = [
  ['js-test-file', /\.(?:test|spec)\.[cm]?[jt]sx?$/],
  ['python-test-file', /(?:^|\/)test_[^/]+\.py$|_test\.py$/],
  ['go-test-file', /_test\.go$/],
  ['test-directory', /(?:^|\/)(?:test|tests|__tests__|spec)\//],
];
const hookMarkers = [
  ['husky', /^\.husky\/[^/_][^/]*$/],
  ['githooks-dir', /^\.githooks\/[^/]+$/],
  ['lefthook', /^lefthook\.ya?ml$/],
  ['pre-commit', /^\.pre-commit-config\.ya?ml$/],
  ['claude-settings', /^\.claude\/settings\.json$/],
  ['pi-extension', /^\.pi\/extensions\/[^/]+\.[cm]?[jt]s$/],
];
const ciMarkers = [
  ['github-actions', /^\.github\/workflows\/[^/]+\.ya?ml$/],
  ['gitlab-ci', /^\.gitlab-ci\.ya?ml$/],
  ['circleci', /^\.circleci\/config\.ya?ml$/],
  ['azure-pipelines', /^azure-pipelines\.ya?ml$/],
  ['buildkite', /^\.buildkite\/[^/]+\.ya?ml$/],
];
const unparsedBuildFiles = /^(?:Makefile|GNUmakefile|justfile|Justfile|Taskfile\.ya?ml|noxfile\.py|tox\.ini|Rakefile|build\.gradle(?:\.kts)?|pom\.xml)$/;
const overlayFiles = /^(?:feature-map\.md|standards\.md|merge\.md|formal\/.+\.md|notes\/[^/]+\.md|overrides\/[^/]+\.md)$/;

const byPath = (a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
const sortStrings = values => [...new Set(values)].sort();

function packageScripts(view) {
  const { value } = view.json('package.json');
  const scripts = value && typeof value.scripts === 'object' && !Array.isArray(value.scripts) ? value.scripts : {};
  // The command body is hashed, not copied: scripts can embed credentials, and a report must not carry them.
  return Object.keys(scripts).sort().filter(name => typeof scripts[name] === 'string')
    .map(name => ({ source: 'package.json', name, commandSha256: sha256(scripts[name]), executed: false }));
}

function auditPolicy(view) {
  // Same test as policy selection: a root entry named .vstack in any case means project policy is expected.
  const vstackEntry = view.rootEntries.some(name => name.toLowerCase() === '.vstack');
  if (!view.has(repoPolicyPath)) return { path: repoPolicyPath, present: false, vstackEntry, valid: false, sha256: null, errors: [], protected: [], checks: [], rules: [] };
  const bytes = view.read(repoPolicyPath);
  const { value, error } = view.json(repoPolicyPath);
  const errors = error ? [{ code: 'INVALID_POLICY', detail: error }] : validatePolicy(value);
  const checks = Array.isArray(value?.checks) ? value.checks : [];
  return {
    path: repoPolicyPath,
    present: true,
    vstackEntry,
    valid: errors.length === 0,
    sha256: bytes ? sha256(bytes) : null,
    errors,
    protected: Array.isArray(value?.protected) ? sortStrings(value.protected.filter(p => typeof p === 'string')) : [],
    checks: checks.filter(c => c && typeof c.id === 'string').map(c => ({
      id: c.id, level: c.level ?? null, source: c.source ?? null, kinds: Array.isArray(c.kinds) ? sortStrings(c.kinds) : [],
    })).sort((a, b) => a.id < b.id ? -1 : 1),
    // The fallback is a rule too: it is the domain for every path no other rule matches.
    rules: [...(Array.isArray(value?.rules) ? value.rules : []), ...(value?.fallback ? [{ ...value.fallback, paths: ['**'] }] : [])]
      .filter(r => r && typeof r.id === 'string')
      .map(r => ({ id: r.id, level: r.level ?? null, paths: Array.isArray(r.paths) ? [...r.paths] : [],
        require: Array.isArray(r.require) ? [...r.require] : [] })),
  };
}

function overlay(view) {
  for (const root of ['.vstack', '.vocs/playbooks']) {
    const files = view.files.filter(f => f.startsWith(`${root}/`) && overlayFiles.test(f.slice(root.length + 1)));
    if (files.length) return { root, files };
  }
  return { root: null, files: [] };
}

function layer(id, status, evidence, reason) {
  const { verification } = engineeringLayers.find(l => l.id === id);
  return { id, verification, status, evidence: sortStrings(evidence), ...(reason ? { reason } : {}) };
}

function layers({ view, policy, scripts, tests, controls, baselines, evals }) {
  const staticEvidence = [
    ...view.files.filter(f => staticConfigs.test(f)),
    ...policy.checks.filter(c => c.kinds.some(k => ['lint', 'types', 'security'].includes(k))).map(c => `policy check ${c.id}`),
    ...scripts.filter(s => /^(?:lint|typecheck|types|check)(?::|$)/.test(s.name)).map(s => `package.json script ${s.name}`),
  ];
  const testEvidence = [
    ...(tests.files ? [`${tests.files} test files`] : []),
    ...policy.checks.filter(c => c.kinds.some(k => ['unit', 'regression', 'integration', 'contract', 'negative'].includes(k))).map(c => `policy check ${c.id}`),
  ];
  const formalEvidence = [
    ...policy.checks.filter(c => c.kinds.includes('formal')).map(c => `policy check ${c.id}`),
    ...view.files.filter(f => /^\.(?:vstack|vocs\/playbooks)\/formal\/.+\.md$/.test(f)),
  ];
  const shapeEvidence = view.files.filter(f => /^tsconfig(?:\.[^/]+)?\.json$/.test(f) || f === 'mypy.ini' || f === 'pyrightconfig.json');
  const feedbackEvidence = [...controls.records.map(r => `control ${r.id}`), ...baselines.records.map(b => `ratchet ${b.id}`)];
  return [
    shapeEvidence.length ? layer('codebase-shape', 'present', shapeEvidence) :
      layer('codebase-shape', 'unknown', [], 'type strictness and module boundaries are not analysed by the audit'),
    layer('static-analysis', staticEvidence.length ? 'present' : 'absent', staticEvidence),
    layer('testing', testEvidence.length ? 'present' : 'absent', testEvidence),
    formalEvidence.length ? layer('formal-methods', 'present', formalEvidence) :
      layer('formal-methods', 'unknown', [], 'no registered formal check; the audit cannot detect unregistered ones'),
    layer('runtime-verification', 'unknown', [], 'runtime checks need execution evidence; the audit runs nothing'),
    layer('feedback-loop', feedbackEvidence.length ? 'present' : 'absent', feedbackEvidence),
    evals.length ? layer('judgment-evaluation', 'present', evals) :
      layer('judgment-evaluation', 'unknown', [], 'no evaluation records under .vstack/evals/'),
  ];
}

/**
 * Advisory VM0 to VM5 assessment (spec section 6, amendment A06). Maturity claims need evidence
 * of enforcement, and a static audit sees only declarations. So `level` stops at VM1 (written
 * conventions are themselves the VM1 evidence) and `declared` says what the declarations would
 * support once enforcement is shown. `domains` lists the policy's risk domains, because maturity
 * is judged per domain and risk, not as one ranking.
 */
/**
 * One risk domain (a policy rule or the fallback): VM2 is declared only when that domain's own
 * required checks include both a static check and a test, and the policy protects paths. It
 * never exceeds the repository's declared level, and its demonstrated level stops at VM1.
 */
function domainMaturity(rule, policy, repository) {
  const kinds = new Set(rule.require.flatMap(id => policy.checks.find(c => c.id === id)?.kinds ?? []));
  const staticCheck = ['lint', 'types', 'security'].some(k => kinds.has(k));
  const test = ['unit', 'regression', 'integration', 'contract', 'negative'].some(k => kinds.has(k));
  const declared = repository === 'VM0' ? 'VM0' : repository === 'VM2' && staticCheck && test ? 'VM2' : 'VM1';
  return { id: rule.id, risk: rule.level, paths: rule.paths, requiredChecks: rule.require.length, staticCheck, test,
    level: declared === 'VM0' ? 'VM0' : 'VM1', declared };
}

function maturity({ instructions, overlay: o, policy, byLayer }) {
  const evidence = [];
  let declared = 'VM0';
  if (instructions.length || o.files.length) {
    declared = 'VM1';
    evidence.push(...instructions.slice(0, 5), ...o.files.slice(0, 5));
  }
  const checked = byLayer.get('static-analysis').status === 'present' && byLayer.get('testing').status === 'present';
  if (declared === 'VM1' && checked && policy.valid && policy.protected.length) {
    declared = 'VM2';
    evidence.push(policy.path);
  }
  return {
    level: declared === 'VM0' ? 'VM0' : 'VM1',
    declared,
    advisory: true,
    enforcementVerified: false,
    evidence: sortStrings(evidence),
    domains: policy.valid ? policy.rules.map(rule => domainMaturity(rule, policy, declared)) : [],
    note: 'From declarations only. VM2 and above need evidence that the checks are enforced (for example a verified report or a protected gate run), which a read-only audit cannot observe.',
  };
}

/** Read-only control inventory of one commit (spec section 4, amendment A04: this is not src/inventory.mjs). */
export function auditRepository({ cwd, revision }) {
  const view = openTree(cwd, revision);
  const rootFiles = view.files.filter(f => !f.includes('/'));
  const languages = languageMarkers
    .map(([id, pattern]) => ({ id, evidence: view.files.filter(f => pattern.test(f.split('/').at(-1)) && f.split('/').length <= 2) }))
    .filter(l => l.evidence.length).map(l => ({ id: l.id, evidence: l.evidence.slice(0, 10) }));
  const scripts = packageScripts(view);
  const byConvention = Object.fromEntries(testPath.map(([id, pattern]) => [id, view.files.filter(f => pattern.test(f)).length]));
  const tests = { files: view.files.filter(f => testPath.some(([, pattern]) => pattern.test(f))).length, byConvention };
  const policy = auditPolicy(view);
  const o = overlay(view);
  const instructions = view.files.filter(f => /^(?:AGENTS|CLAUDE|GEMINI)\.md$/i.test(f) || /^\.github\/copilot-instructions\.md$/.test(f) ||
    /^\.cursor\/rules\//.test(f));
  const hooks = hookMarkers.flatMap(([kind, pattern]) => view.files.filter(f => pattern.test(f)).map(path => ({ kind, path }))).sort(byPath);
  const ci = ciMarkers.flatMap(([provider, pattern]) => view.files.filter(f => pattern.test(f)).map(path => ({ provider, path }))).sort(byPath);
  const controls = readControls(view);
  const baselines = readBaselines(view);
  const evals = view.files.filter(f => /^\.vstack\/evals\/[^/]+\.json$/.test(f));
  const builtLayers = layers({ view, policy, scripts, tests, controls, baselines, evals });
  const byLayer = new Map(builtLayers.map(l => [l.id, l]));

  const unknowns = [
    { area: 'test-coverage', reason: 'coverage is not measured; the audit never runs tests' },
    { area: 'known-failures', reason: 'no failure history is read by audit; pass observations to vstack recommend' },
    ...builtLayers.filter(l => l.status === 'unknown').map(l => ({ area: `layer:${l.id}`, reason: l.reason })),
    ...rootFiles.filter(f => unparsedBuildFiles.test(f)).map(f => ({ area: `build-file:${f}`, reason: 'targets are not parsed; nothing was run' })),
    ...(view.has('package.json') && !view.json('package.json').value ? [{ area: 'package.json', reason: 'unreadable or invalid JSON' }] : []),
  ].sort((a, b) => a.area < b.area ? -1 : 1);

  const body = {
    schemaVersion: 1,
    kind: 'audit',
    advisory: true,
    revision: view.commit,
    tree: view.tree,
    languages,
    scripts,
    tests,
    policy,
    overlay: o,
    instructions,
    hooks,
    ci,
    controls: { records: controls.records, errors: controls.errors },
    ratchets: { records: baselines.records.map(({ id, path, version, scanner, findings }) => ({ id, path, version, scanner, findings: findings.length })), errors: baselines.errors },
    layers: builtLayers,
    maturity: maturity({ instructions, overlay: o, policy, byLayer }),
    unknowns,
  };
  return { ...body, digest: sha256(canonicalJSON(body)) };
}
