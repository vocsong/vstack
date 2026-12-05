import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { git, withGitRun, workspaceRoot } from '../git.mjs';
import { parseJSON, requireOutside } from '../policy.mjs';

const npmScriptOrder = [
  ['lint', ['lint']],
  ['typecheck', ['types']],
  ['types', ['types']],
  ['build', ['build']],
  ['test', ['unit', 'regression']],
];

const riskyMatchers = [
  { id: 'auth', pattern: /(?:^|\/)(?:auth|authentication|authorization|permission|permissions|credentials|crypto)(?:\/|$)/i, level: 'V3', ci: 'suggested' },
  { id: 'migrations', pattern: /(?:^|\/)(?:migrations|migrate)(?:\/|$)/i, level: 'V3', ci: 'suggested' },
  { id: 'critical', pattern: /(?:^|\/)(?:sandbox|isolation|payments|safety-critical)(?:\/|$)/i, level: 'V4', ci: 'required' },
];

function npmCliPath(cwd) {
  const bin = dirname(process.execPath);
  const candidates = [
    'node_modules/npm/bin/npm-cli.js',
    '../lib/node_modules/npm/bin/npm-cli.js',
    '../share/nodejs/npm/bin/npm-cli.js',
  ].map(p => resolve(bin, p));
  const found = candidates.find(p => statSync(p, { throwIfNoEntry: false })?.isFile());
  return found ? requireOutside(cwd, found) : null;
}

function walkFiles(root, maxDepth = 4) {
  const files = [];
  function visit(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', '.vstack-state'].includes(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full, depth + 1);
      else if (entry.isFile()) files.push(relative(root, full).replaceAll('\\', '/'));
    }
  }
  visit(root, 0);
  return files.sort();
}

function detectDefaultBranch(cwd) {
  return withGitRun(() => {
    try {
      const sym = git(cwd, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').toString().trim();
      if (sym.startsWith('origin/')) return sym.slice('origin/'.length);
    } catch { /* no origin/HEAD */ }
    for (const name of ['main', 'master']) {
      try {
        git(cwd, 'rev-parse', '--verify', `refs/heads/${name}`);
        return name;
      } catch { /* try next */ }
    }
    try {
      const head = git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD').toString().trim();
      if (head && head !== 'HEAD') return head;
    } catch { /* detached */ }
    return 'main';
  });
}

function parseNodeScripts(cwd, rootFiles) {
  if (!rootFiles.includes('package.json')) return { present: false, scripts: [], checks: [] };
  const raw = readFileSync(join(cwd, 'package.json'));
  const manifest = parseJSON(raw);
  const scriptsObj = manifest && typeof manifest.scripts === 'object' && !Array.isArray(manifest.scripts) ? manifest.scripts : {};
  const names = npmScriptOrder.map(([n]) => n).filter(n => typeof scriptsObj[n] === 'string' && scriptsObj[n].trim());
  const selected = names.includes('typecheck') ? names.filter(n => n !== 'types') : names;
  const npmCli = npmCliPath(cwd);
  const checks = [];
  for (const [name, kinds] of npmScriptOrder) {
    if (!selected.includes(name)) continue;
    const isTest = name === 'test';
    const cmd = scriptsObj[name].trim();
    const isNodeTest = isTest && /^node\s+--test(?:\s|$)/.test(cmd);
    let argv;
    let report = 'exit';
    let finalKinds = kinds;
    if (isNodeTest) {
      argv = ['node', '--test', ...cmd.replace(/^node\s+--test\s*/, '').split(/\s+/).filter(Boolean)];
      report = 'tap';
    } else if (npmCli) {
      argv = ['node', npmCli, 'run', name];
      if (isTest) {
        // Exit-only npm test wrappers use build kind so policy validation succeeds cleanly unless a parsed test report is configured.
        finalKinds = ['build'];
        report = 'exit';
      }
    } else {
      continue;
    }
    checks.push({
      id: `npm.${name}`,
      kinds: finalKinds,
      level: 'V1',
      source: 'run',
      argv,
      timeoutMs: 300000,
      report,
      ...(report !== 'exit' ? { minTests: 1 } : {}),
      description: `Run discovered npm script "${name}" from package.json.`,
      rationale: 'Keep the repository package.json verification script in the machine-checked policy.',
    });
  }
  return { present: true, scripts: selected, checks };
}

/** Discover repo facts (languages, runners, CI, risky paths, instruction files) without executing candidate code. */
export function discoverRepo(workspace) {
  const cwd = workspaceRoot(workspace);
  const files = walkFiles(cwd, 4);
  const rootFiles = files.filter(f => !f.includes('/'));

  const languages = [];
  const checks = [];

  const node = parseNodeScripts(cwd, rootFiles);
  if (node.present) {
    languages.push('node');
    checks.push(...node.checks);
  }

  const hasPython = rootFiles.some(f => ['pyproject.toml', 'pytest.ini', 'setup.py', 'requirements.txt'].includes(f)) ||
    files.some(f => f.endsWith('.py'));
  if (hasPython) {
    languages.push('python');
    let pyprojectHasPytest = false;
    if (rootFiles.includes('pyproject.toml')) {
      try { pyprojectHasPytest = /\[tool\.pytest/i.test(readFileSync(join(cwd, 'pyproject.toml'), 'utf8')); }
      catch { /* unreadable */ }
    }
    const pytestConfig = rootFiles.includes('pytest.ini') || pyprojectHasPytest || files.some(f => /(?:^|\/)test_[^/]+\.py$|_test\.py$/.test(f));
    if (pytestConfig) {
      checks.push({
        id: 'python.pytest',
        kinds: ['unit', 'regression'],
        level: 'V1',
        source: 'run',
        argv: ['python', '-m', 'pytest', '-q', '--junitxml={report}'],
        timeoutMs: 300000,
        report: 'junit',
        minTests: 1,
        description: 'Run Python pytest suite with JUnit XML reporting.',
        rationale: 'Verify discovered Python tests with parsed test counts.',
      });
    }
  }

  if (rootFiles.includes('go.mod')) {
    languages.push('go');
    checks.push({
      id: 'go.test',
      kinds: ['build'],
      level: 'V1',
      source: 'run',
      argv: ['go', 'test', './...'],
      timeoutMs: 300000,
      report: 'exit',
      description: 'Run Go test suite discovered from go.mod.',
      rationale: 'Keep Go verification in the machine-checked policy.',
    });
  }

  if (rootFiles.includes('Cargo.toml')) {
    languages.push('rust');
    checks.push({
      id: 'cargo.test',
      kinds: ['build'],
      level: 'V1',
      source: 'run',
      argv: ['cargo', 'test'],
      timeoutMs: 300000,
      report: 'exit',
      description: 'Run Rust cargo test suite discovered from Cargo.toml.',
      rationale: 'Keep Cargo verification in the machine-checked policy.',
    });
  }

  const ciWorkflows = files.filter(f => /^\.github\/workflows\/.+\.ya?ml$/i.test(f) || f === '.gitlab-ci.yml');
  const riskyAreas = riskyMatchers
    .filter(m => files.some(f => m.pattern.test(f)))
    .map(({ id, level, ci }) => ({ id, level, ci }));

  const instructionFiles = files.filter(f => /^(?:AGENTS|CLAUDE|GEMINI)\.md$/i.test(f) || /^\.(?:claude|pi|vocs|vstack)\//.test(f));
  const hasAgentsMd = rootFiles.includes('AGENTS.md');
  const hasClaudeMd = rootFiles.includes('CLAUDE.md');
  let claudeImportsAgents = true;
  if (hasAgentsMd && hasClaudeMd) {
    const claudeText = readFileSync(join(cwd, 'CLAUDE.md'), 'utf8');
    claudeImportsAgents = /AGENTS\.md/i.test(claudeText);
  }

  const hasLegacyOverlay = existsSync(join(cwd, '.vocs', 'playbooks'));
  const hasModernOverlay = existsSync(join(cwd, '.vstack', 'policy.json'));
  const defaultBranch = detectDefaultBranch(cwd);

  const recommendedPreset = riskyAreas.some(a => a.level === 'V4')
    ? 'strict'
    : (languages.length > 1 || riskyAreas.length > 0 || ciWorkflows.length > 0)
      ? 'standard'
      : 'light';

  return {
    cwd,
    defaultBranch,
    languages,
    checks,
    ciWorkflows,
    riskyAreas,
    instructionFiles,
    claudeImportsAgents,
    hasLegacyOverlay,
    hasModernOverlay,
    recommendedPreset,
  };
}
