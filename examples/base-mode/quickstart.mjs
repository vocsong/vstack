import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('guide has a Quickstart heading', () => {
  assert.match(readFileSync(new URL('../guide.md', import.meta.url), 'utf8'), /^## Quickstart\s*$/m);
});
