import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { plan } from '../src/plan.mjs';
import { validatePolicy } from '../src/policy.mjs';
import { validateTask } from '../src/task.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = path => readFileSync(resolve(root, path), 'utf8');
const json = path => JSON.parse(read(path));
const pages = ['README.md', ...readdirSync(join(root, 'docs')).filter(file => file.endsWith('.md')).map(file => `docs/${file}`)];
const fences = /^ {0,3}(`{3,}|~{3,})[^\n]*\r?\n([\s\S]*?)^ {0,3}\1[ \t]*\r?$/gm;
const withoutCode = text => text.replace(fences, '').replace(/(`+)[^\n]*?\1/g, '');

function anchors(markdown) {
  const result = new Set(), occurrences = new Map();
  for (const [, heading] of markdown.replace(fences, '').matchAll(/^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?\r?$/gm)) {
    const slug = heading.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
    const count = occurrences.get(slug) ?? 0;
    result.add(count ? `${slug}-${count}` : slug);
    occurrences.set(slug, count + 1);
  }
  return result;
}

test('README, top-level docs and skill Markdown point to existing local targets', () => {
  const skillPages = readdirSync(join(root, 'skills'), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    .map(entry => relative(root, join(entry.parentPath, entry.name)));
  for (const page of [...pages, ...skillPages]) {
    const text = withoutCode(read(page));
    // Inline destinations and reference definitions; external URLs are intentionally not fetched.
    const targets = text.matchAll(/\]\(\s*(?:<([^>\n]+)>|((?:[^\s()]|\([^()]*\))+))|^ {0,3}\[[^\]\n]+\]:\s*(?:<([^>\n]+)>|(\S+))/gm);
    for (const [, angled, bare, refAngled, refBare] of targets) {
      const target = angled ?? bare ?? refAngled ?? refBare;
      if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(target)) continue;
      const [path, fragment] = target.split('#', 2);
      const dest = path ? resolve(root, dirname(page), decodeURIComponent(path.split('?')[0])) : resolve(root, page);
      assert.ok(existsSync(dest), `${page}: missing link target ${target}`);
      if (fragment && dest.endsWith('.md')) {
        assert.ok(anchors(read(dest)).has(decodeURIComponent(fragment)), `${page}: missing heading ${target}`);
      }
    }
  }
});

test('Claude marketplace points at the skills-only plugin in this repo', () => {
  for (const manifest of ['.claude-plugin/marketplace.json', '.claude-plugin/plugin.json']) {
    assert.ok(existsSync(join(root, manifest)), `Missing Claude manifest: ${manifest}`);
  }
  const marketplace = json('.claude-plugin/marketplace.json');
  const plugin = json('.claude-plugin/plugin.json');
  assert.deepEqual(Object.keys(marketplace).sort(), ['$schema', 'name', 'owner', 'plugins']);
  assert.equal(marketplace.name, 'vstack');
  assert.ok(marketplace.owner.name);
  assert.equal(marketplace.plugins.length, 1);
  const [entry] = marketplace.plugins;
  assert.equal(entry.name, plugin.name);
  assert.equal(plugin.name, 'vstack');
  assert.equal(entry.source, './');
  assert.deepEqual(Object.keys(entry).sort(), ['description', 'name', 'source']);
  assert.deepEqual(Object.keys(plugin).sort(), ['author', 'description', 'name', 'version']);
  const source = resolve(root, entry.source);
  assert.ok(statSync(join(source, '.claude-plugin', 'plugin.json')).isFile());
  // Claude discovers skills/ by convention, as it does for the reference plugin.
  assert.ok(statSync(join(source, 'skills', 'vcore', 'SKILL.md')).isFile());
  for (const path of ['bin', 'agents', 'commands', 'hooks', '.mcp.json', '.lsp.json']) {
    assert.equal(existsSync(join(source, path)), false, `Unexpected global plugin component: ${path}`);
  }
});

test('Pi manifest exposes only the shared skills directory', () => {
  const pkg = json('package.json');
  assert.deepEqual(pkg.pi, { skills: ['./skills'] });
  assert.ok(pkg.keywords.includes('pi-package'));
  for (const dir of pkg.pi.skills) {
    assert.ok(statSync(resolve(root, dir, 'vcore', 'SKILL.md')).isFile());
  }
});

const literals = text => Array.from(text.matchAll(/'([\w-]+)'/g), ([, name]) => name);

test('fenced CLI examples only use flags accepted by their command and type', () => {
  const verifySource = read('src/commands/verify.mjs');
  const attestSource = read('src/commands/attest.mjs');
  const replaySource = read('src/commands/replay.mjs');
  const onboardSource = read('src/commands/onboard.mjs');
  // Read the arrays that feed parseArgs, not a second list of documented flag names.
  const array = (text, name) => {
    const declaration = text.match(new RegExp(`const ${name} = \\[([^\\]]*)\\]`));
    assert.ok(declaration, `Cannot find ${name} CLI option declaration`);
    return literals(declaration[1]);
  };
  const common = array(verifySource, 'common');
  const verify = [...common, ...array(verifySource, 'verifyOnly')];
  const gate = verify.filter(flag => !read('src/commands/gate.mjs').includes(`--${flag} is not supported by gate`));
  const attest = [...array(attestSource, 'bindings'), ...array(attestSource, 'common')];
  const typeFields = new Map(Array.from(attestSource.matchAll(/^  '?([a-z-]+)'?: (\[[^\n\]]*\]),$/gm),
    ([, type, fields]) => [type, literals(fields)]));
  const replay = [...array(replaySource, 'common'), ...array(replaySource, 'local')];
  const onboard = [...array(onboardSource, 'stringOpts'), ...array(onboardSource, 'boolOpts')];
  const improvement = Object.fromEntries(['audit', 'recommend', 'controls', 'ratchet', 'eval'].map(name =>
    [name, array(read(`src/commands/${name}.mjs`), 'stringOpts')]));
  const commands = new Map(Object.entries({ plan: common, verify, gate, attest, replay, onboard, ...improvement }));
  const rootFlags = ['help', 'version'].filter(flag => read('cli/vstack.mjs').includes(`'--${flag}'`));

  const seen = new Set();
  for (const page of [...pages, 'examples/vocs-code/ac18-run.md', 'skills/vstack/SKILL.md', 'skills/vstack-install/SKILL.md']) {
    for (const [, , block] of read(page).matchAll(fences)) {
      for (const line of block.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
        assert.doesNotMatch(line, /^\s*node\s+bin\/vstack\.mjs(?:\s|$)/, `${page}: obsolete CLI path`);
        const match = /^\s*(?:vstack|node\s+cli\/vstack\.mjs)\s+(\S+)(.*)$/.exec(line);
        if (!match) continue;
        const [, op, args] = match;
        if ((rootFlags.includes(op.slice(2)) && op.startsWith('--') || op === '-h') && !args.trim()) continue;
        const supported = commands.get(op);
        assert.ok(supported, `${page}: unknown or unavailable command ${op}`);
        if (args.trim() === '--help') continue;
        seen.add(op);
        const type = op === 'attest' && /--type(?:=|\s+)["']?([\w-]+)/.exec(args)?.[1];
        if (op === 'attest') assert.ok(typeFields.has(type), `${page}: unknown attestation type ${type}`);
        const allowed = [...supported, ...(typeFields.get(type) ?? []), ...(type === 'evidence' ? ['counts'] : [])];
        // Keep quoted values together; look for actual option tokens, not `--` inside a value.
        for (const [token] of args.matchAll(/(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"'])+/g)) {
          const option = token.replace(/^(["'])(.*)\1$/, '$2').split('=', 1)[0];
          if (!/^-{1,2}[a-z]/i.test(option)) continue;
          assert.ok(option.startsWith('--') && allowed.includes(option.slice(2)),
            `${page}: ${op} does not accept ${option}${type ? ` for ${type}` : ''}`);
        }
      }
    }
  }
  assert.ok(seen.has('replay'), 'No replay example exercised CLI flag validation');
  for (const op of Object.keys(improvement)) assert.ok(seen.has(op), `No ${op} example exercised CLI flag validation`);
});

test('CLI help scopes optional task pins to the advisory starter', () => {
  const help = execFileSync(process.execPath, [join(root, 'cli/vstack.mjs'), '--help'], { encoding: 'utf8' });
  assert.match(help, /\[--task FILE --task-sha256 HASH\]/);
  assert.match(help, /base tree has no root entry named \.vstack \(case-insensitive\)/);
  assert.match(help, /task pin is optional only in the advisory starter/i);
  assert.match(help, /vstack replay [^\n]+ --task FILE --task-sha256 HASH/);
});

test('the presets and every example policy and task validate', () => {
  const examples = readdirSync(join(root, 'examples'), { recursive: true });
  for (const path of ['policies/baseline.json', 'policies/starter.json', ...examples.filter(file => basename(file) === 'policy.json').map(file => join('examples', file))]) {
    assert.deepEqual(validatePolicy(json(path)), [], path);
  }
  for (const file of examples.filter(file => basename(file) === 'task.json')) {
    const path = join(root, 'examples', file);
    assert.deepEqual(validateTask(json(path)), [], relative(root, path));
    const checks = new Set(json(join(dirname(path), 'policy.json')).checks.map(check => check.id));
    assert.ok(json(path).criteria.every(criterion => criterion.checks.every(id => checks.has(id))), `${file}: unknown criterion check`);
  }
});

test('the baseline raises levels for the intended paths without lowering the task', () => {
  const policy = json('policies/baseline.json');
  assert.ok(policy.checks.every(check => check.source === 'attested' && check.description && check.rationale));
  const cases = [
    [['docs/start.md'], 'V0', ['docs']],
    [['AGENTS.md'], 'V3', ['docs', 'agent-instructions'], ['policy-owner']],
    [['CLAUDE.md'], 'V3', ['docs', 'agent-instructions'], ['policy-owner']],
    [['.claude/settings.json'], 'V3', ['agent-instructions'], ['policy-owner']],
    ...['GEMINI.md', 'CLAUDE.local.md'].map(path => [[path], 'V3', ['docs', 'agent-instructions'], ['policy-owner']]),
    ...[
      'packages/app/AGENTS.md', 'packages/app/CLAUDE.md', '.cursor/rules/project.mdc',
      '.pi/settings.json', '.codex/config.toml', '.github/copilot-instructions.md',
      'skills/example/SKILL.md', 'nested/skills/group/example/SKILL.md', '.vocs/playbooks/standards.md',
      '.cursorrules', '.windsurfrules', '.clinerules', 'packages/app/.claude/settings.json',
      '.github/instructions/app.instructions.md', '.github/prompts/review.prompt.md', '.mcp.json',
    ].map(path => [[path], 'V3', ['agent-instructions'], ['policy-owner']]),
    [['src/widget.js'], 'V1', ['default']],
    [['.github/workflows/ci.yml'], 'V2', ['delivery']],
    ...['.github/actions/setup/action.yml', '.github/CODEOWNERS', 'docker-compose.yml',
      'services/web/Dockerfile.prod', 'containers/docker-compose.dev.yaml', 'deployments/compose.prod.yml',
    ].map(path => [[path], 'V2', ['delivery']]),
    [['deploy/service.yaml'], 'V2', ['delivery']],
    [['apps/web/package.json'], 'V2', ['dependencies']],
    [['apps/web/pnpm-lock.yaml'], 'V2', ['dependencies']],
    [['db/migrations/001.sql'], 'V3', ['migrations']],
    [['src/auth/routes.js'], 'V3', ['auth']],
    [['src/permissions/model.js'], 'V3', ['auth']],
    [['.vstack/policy.json', 'package-lock.json'], 'V3', ['dependencies', 'verification-policy'], ['policy-owner']],
    [['src/sandbox/runtime.js'], 'V4', ['critical']],
    [['docs/start.md'], 'V3', ['docs'], [], 'V3'],
  ];
  for (const [paths, level, rules, approvals = [], minimum = 'V0'] of cases) {
    const result = plan({ policy, paths, task: { level: minimum, criteria: [], scope: { include: ['**'] } } });
    assert.deepEqual(result.errors, [], paths.join(', '));
    assert.deepEqual(result.violations, []);
    assert.equal(result.level, level, paths.join(', '));
    assert.deepEqual(result.rules.map(rule => rule.id), rules, paths.join(', '));
    assert.deepEqual(result.approvals, approvals);
  }
});
