import test from 'node:test';
import assert from 'node:assert/strict';
import { matchGlob, validateGlob } from '../src/glob.mjs';

test('globs span directories and include dotfiles', () => {
  for (const file of ['src/a.ts', 'src/.hidden/b.tsx', 'src/.x.ts']) {
    assert.equal(matchGlob(file, 'src/**/*.{ts,tsx}'), true, file);
  }
  assert.equal(matchGlob('src/a/b.ts', 'src/?.ts'), false);
  assert.equal(matchGlob('src/a.ts', 'src/?.ts'), true);
  assert.equal(matchGlob('foo/b.ts', '{foo,bar}/b.ts'), true);
});

test('a slash followed by trailing globstars requires a descendant for ordinary and dot paths', () => {
  assert.equal(matchGlob('src', 'src/**'), false);
  assert.equal(matchGlob('src/file', 'src/**'), true);
  assert.equal(matchGlob('src', '**/src/**/**'), false);
  assert.equal(matchGlob('src', '**/**'), true);
  assert.equal(matchGlob('.github', '.github/**'), false);
  assert.equal(matchGlob('.github/workflows/ci.yml', '.github/**'), true);
});

test('reject unsafe or ambiguous glob paths', () => {
  for (const glob of ['/abc', 'a\\b', 'a/../b', './a', 'a//b', 'a/', '', 'a\nb']) {
    assert.equal(validateGlob(glob), false, JSON.stringify(glob));
  }
});
