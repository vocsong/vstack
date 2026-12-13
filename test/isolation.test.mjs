import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseOptions } from '../src/commands/verify.mjs';
import { executeCheck } from '../src/runner.mjs';
import { isolatedLaunch } from '../src/isolation.mjs';
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const image = `sha256:${'a'.repeat(64)}`;
const args = ['--workspace','fixture','--base','b','--candidate','c','--isolation-image'];
test('verify and gate accept only a pinned local image identity', () => {
  assert.equal(parseOptions([...args,image],true,true).isolationImage,image);
  for (const invalid of ['node:latest','',image+'1','sha256:abc']) {
    assert.throws(() => parseOptions([...args,invalid],true,true));
  }
});

test('the Docker client uses an empty private config, never operator proxy defaults', t => {
  const root = mkdtempSync(join(tmpdir(),'vstack-config-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const {env} = isolatedLaunch({isolationImage:image, bundle:join(root,'source.bundle'),
    base:'base',candidate:'head',argv:['node','--test']});
  assert.ok(env.DOCKER_CONFIG.startsWith(join(root,'docker-')));
  assert.deepEqual(readdirSync(env.DOCKER_CONFIG),[]);
});

test('an invalid isolation request never falls back to a direct host command', async t => {
  const cwd = mkdtempSync(join(tmpdir(),'vstack-guard-'));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  const result = await executeCheck({id:'canary',kinds:['build'],source:'run',timeoutMs:5000,report:'exit',
    argv:['node','-e',`require('node:fs').writeFileSync('host-marker','unexpected')`]},
    {cwd,tmpDir:cwd,env:process.env,isolationImage:'latest'});
  assert.equal(existsSync(join(cwd,'host-marker')),false);
  assert.equal(result.status,'ERROR');
});
