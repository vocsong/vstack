import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { workspacePath } from '../src/workspace-path.mjs';

test('workspace containment resolves existing ancestors and compares whole segments', ctx => {
  const root = mkdtempSync(join(tmpdir(), 'vstack-path-test-'));
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'Long Workspace Name');
  const alias = join(root, 'alias');
  const sibling = `${workspace}-sibling`;
  mkdirSync(workspace);
  mkdirSync(sibling);
  symlinkSync(workspace, alias, 'junction');
  const actualWorkspace = realpathSync.native(workspace);
  const child = (...parts) => join(...parts, 'missing', 'logs');
  const expected = { actual: child(actualWorkspace), inside: true };

  assert.equal(workspacePath(workspace, workspace).inside, true);
  assert.deepEqual(workspacePath(workspace, child(workspace)), expected);
  assert.deepEqual(workspacePath(workspace, child(alias)), expected);
  assert.equal(workspacePath(alias, child(workspace)).inside, true);
  assert.equal(workspacePath(workspace, child(sibling)).inside, false);
  assert.equal(workspacePath(workspace, child(workspace, '..cache')).inside, true);

  if (process.platform === 'win32') {
    const mixedCase = join(root, 'long WORKSPACE name');
    assert.equal(workspacePath(mixedCase, child(workspace)).inside, true);
    assert.equal(workspacePath(workspace, child(mixedCase)).inside, true);
    // vstack verify passes checks SystemRoot but not ComSpec, so fall back to the system shell.
    const shell = process.env.ComSpec ?? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
    const short = execFileSync(shell, ['/d', '/u', '/c', 'for %I in (.) do @echo %~fsI'],
      { cwd: workspace, encoding: 'utf16le' }).trim();
    if (basename(short).toLowerCase() === basename(workspace).toLowerCase()) {
      ctx.diagnostic('8.3 alias assertions not run: the temp volume did not generate a short name');
    } else {
      assert.deepEqual(workspacePath(actualWorkspace, child(short)), expected);
      assert.deepEqual(workspacePath(short, child(actualWorkspace)), expected);
    }
  }
});
