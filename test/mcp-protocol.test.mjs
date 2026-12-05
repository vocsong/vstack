import test from 'node:test';
import assert from 'node:assert/strict';
import { toolList } from '../src/mcp/protocol.mjs';

test('discovery lists exactly the five project tools in order', () => {
  assert.deepEqual(toolList().tools.map(tool => tool.name), ['plan', 'verify', 'gate', 'status', 'report']);
});
