import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fingerprintCheck } from '../src/fingerprint.mjs';

test('only committed files matching inputs change inputsSha256', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'vstack-fingerprint-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  const runtime = { node: process.version, platform: process.platform, arch: process.arch, git: git('--version') };
  const check = { id: 'unit', inputs: ['*.mjs'] };
  const commit = message => {
    git('add', '.');
    git('commit', '-qm', message);
    return fingerprintCheck(check, { cwd, candidate: git('rev-parse', 'HEAD'), runtime });
  };
  writeFileSync(join(cwd, 'test.mjs'), '// initial');
  writeFileSync(join(cwd, 'notes.md'), 'initial');
  const before = commit('Set up fixture');
  writeFileSync(join(cwd, 'notes.md'), 'updated');
  assert.deepEqual(commit('Change unrelated file'), before);
  writeFileSync(join(cwd, 'test.mjs'), '// updated');
  assert.equal(fingerprintCheck(check, { cwd, candidate: git('rev-parse', 'HEAD'), runtime }).inputsSha256,
    before.inputsSha256);
  const after = commit('Change matched file');
  assert.equal(after.definitionSha256, before.definitionSha256);
  assert.notEqual(after.inputsSha256, before.inputsSha256);
});
