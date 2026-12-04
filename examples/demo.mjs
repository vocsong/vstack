import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../src/policy.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'vstack-demo-'));
const workspace = join(tmp, 'candidate');
const fixture = file => fileURLToPath(new URL(file, import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8' }).trim();
const digest = file => sha256(readFileSync(file));

try {
  mkdirSync(join(workspace, '.vstack'), { recursive: true });
  mkdirSync(join(workspace, 'test'));
  copyFileSync(fixture('base-mode/.vstack/policy.json'), join(workspace, '.vstack', 'policy.json'));
  copyFileSync(fixture('base-mode/quickstart.mjs'), join(workspace, 'test', 'quickstart.mjs'));
  const task = join(tmp, 'task.json'), policy = join(tmp, 'policy.json');
  copyFileSync(fixture('task.json'), task);
  copyFileSync(fixture('policy.json'), policy);
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.email', 'demo@example.invalid');
  git('config', 'user.name', 'vstack Demo');
  git('config', 'commit.gpgSign', 'false');
  const guide = join(workspace, 'guide.md');
  writeFileSync(guide, '# Product\n');
  git('add', '.');
  git('commit', '-qm', 'Base with verification policy');
  const base = git('rev-parse', 'HEAD');
  for (const [mode, body, exit, outcome] of [
    ['base', '# Product\n\n## Quickstart\n', 0, 'PASS'],
    ['pinned', '# Product\n\nNo start section.\n', 1, 'FAIL'],
  ]) {
    writeFileSync(guide, body);
    git('add', 'guide.md');
    git('commit', '-qm', `Candidate guide (${mode})`);
    const common = ['--workspace', workspace, '--base', base, '--candidate', git('rev-parse', 'HEAD'),
      '--task', task, '--task-sha256', digest(task)];
    const policyArgs = mode === 'pinned' ? ['--policy', policy, '--policy-sha256', digest(policy)] : [];
    const result = spawnSync(process.execPath, [fixture('../bin/vstack.mjs'), 'verify', ...common, ...policyArgs],
      { encoding: 'utf8' });
    if (result.error) throw result.error;
    console.log(result.stdout.trim());
    assert.equal(result.status, exit, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.outcome, outcome);
    assert.equal(report.policySource.mode, mode);
    assert.equal(report.checks[0].counts.tests, 1);
    assert.equal(report.checks[0].counts[outcome.toLowerCase()], 1);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
