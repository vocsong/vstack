import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync,mkdirSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync,spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { plan,tapCounts,verifyCandidate,sha256,reviewPayload } from '../src/core.mjs';

const cli = fileURLToPath(new URL('../bin/aevf.mjs',import.meta.url));
const tap = 'TAP version 13\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
const check = (kind='lint',over={}) => ({id:kind,kind,level:'V0',
  argv:[process.execPath,'-e',''],timeoutMs:5000,report:'exit',...over});
const tapCheck = kind => check(kind,{argv:[process.execPath,'--test','--test-reporter=tap','example.test.cjs'],report:'tap'});
const policy = () => ({version:1,protected:['.github/'],risk:[],checks:[check()],reviewers:[]});
const task = () => ({version:1,id:'demo',implementer:'builder',level:'V0',scope:['guide.md'],
  criteria:[{id:'c1',description:'The docs pass.',checks:['lint']}]});
function repo(ctx) {
  const root = mkdtempSync(join(tmpdir(),'aevf-test-')),cwd=join(root,'repo'); mkdirSync(cwd);
  ctx.after(() => rmSync(root,{recursive:true,force:true}));
  const git = (...argv) => execFileSync('git',argv,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init','-q'); git('config','user.name','Test'); git('config','user.email','test@example.invalid');
  writeFileSync(join(cwd,'guide.md'),'before\n');
  writeFileSync(join(cwd,'example.test.cjs'),"require('node:test')('example', () => require('node:assert/strict').equal(2+2,4));\n");
  git('add','.'); git('commit','-qm','base');
  const base=git('rev-parse','HEAD');
  writeFileSync(join(cwd,'guide.md'),'after\n');
  git('add','.'); git('commit','-qm','candidate');
  return {root,cwd,git,base,candidate:git('rev-parse','HEAD')};
}
const run = (r,p=policy(),t=task(),reviews=[]) => verifyCandidate({...r,rawPolicy:JSON.stringify(p),
  rawTask:JSON.stringify(t),rawReviews:JSON.stringify(reviews)});

test('TAP rejects empty, skipped, duplicate and inconsistent counters', () => {
  assert.equal(tapCounts(tap).tests,1);
  for (const s of ['',tap.replace('# tests 1','# tests 0'),tap.replace('# skipped 0','# skipped 1'),
    tap.replace('# pass 1','# pass 0'),tap+'# fail 0\n']) assert.equal(tapCounts(s),null);
});
test('planner blocks out-of-scope changes and policy edits', () => {
  assert.throws(() => plan(policy(),task(),['other.md']),/out of scope/);
  assert.throws(() => plan(policy(),task(),['.github/workflows/test.yml']),/protected path/);
});
test('path rules raise assurance and cannot be downgraded', () => {
  const p=policy(); p.risk=[{prefix:'guide.md',level:'V3'}];
  assert.throws(() => plan(p,task(),['guide.md']),/mandatory control/);
});
test('criterion mapping cannot refer to a missing check', () => {
  const t=task(); t.criteria[0].checks=['nonexistent'];
  assert.throws(() => plan(policy(),t,['guide.md']),/unknown checks/);
});
test('duplicate controls and invalid report types are rejected', () => {
  const p=policy(); p.checks.push(check());
  assert.throws(() => plan(p,task(),['guide.md']),/duplicate/);
  p.checks=[check('unit')];
  assert.throws(() => plan(p,task(),['guide.md']),/TAP/);
});
test('verification passes for the exact committed clean candidate', async ctx => {
  const r=repo(ctx); const report=await run(r);
  assert.equal(report.status,'PASSED'); assert.equal(report.candidate,r.candidate);
  assert.equal(report.policySha256,sha256(JSON.stringify(policy())));
  assert.equal(report.checks[0].status,'PASSED');
});
test('old candidate and dirty workspace do not pass', async ctx => {
  const r=repo(ctx); const stale=await run({...r,candidate:r.base});
  assert.match(stale.blockers[0],/does not match/);
  writeFileSync(join(r.cwd,'guide.md'),'dirty');
  assert.match((await run(r)).blockers[0],/dirty/);
});
test('candidate changes during a check invalidate the result', async ctx => {
  const r=repo(ctx); const p=policy();
  p.checks[0].argv=[process.execPath,'-e',"require('node:fs').writeFileSync('guide.md','new')"];
  const report=await run(r,p);
  assert.equal(report.status,'BLOCKED'); assert.match(report.blockers[0],/dirty/);
});
test('nonzero is FAILED; unavailable process and timeout are ERROR', async ctx => {
  const r=repo(ctx), p=policy();
  p.checks[0].argv=[process.execPath,'-e','process.exitCode=1'];
  assert.equal((await run(r,p)).status,'FAILED');
  p.checks[0].argv=['aevf-command-that-does-not-exist-123'];
  assert.equal((await run(r,p)).checks[0].reason,'SPAWN_ERROR');
  p.checks[0] = check('lint',{argv:[process.execPath,'-e','setTimeout(()=>{},10000)'],timeoutMs:30});
  assert.equal((await run(r,p)).checks[0].reason,'TIMEOUT');
});
test('exit zero alone cannot satisfy a TAP test control', async ctx => {
  const r=repo(ctx), p=policy();
  p.checks[0].report='tap';
  const report=await run(r,p);
  assert.equal(report.status,'FAILED');
  assert.equal(report.checks[0].reason,'MISSING_OR_INCOMPLETE_TEST_SUMMARY');
});
test('CLI blocks a modified policy pin and emits a machine-readable result', ctx => {
  const r=repo(ctx), pf=join(r.root,'policy.json'), tf=join(r.root,'task.json');
  const p=JSON.stringify(policy()), t=JSON.stringify(task()); writeFileSync(pf,p+'\n'); writeFileSync(tf,t);
  const result=spawnSync(process.execPath,[cli,'verify','--workspace',r.cwd,'--base',r.base,
    '--candidate',r.candidate,'--policy',pf,'--policy-sha256',sha256(p),'--task',tf,'--task-sha256',sha256(t)],{encoding:'utf8'});
  assert.equal(result.status,2); assert.match(JSON.parse(result.stdout).blockers[0],/policy digest/);
});
test('V2 gates independent review and binds signature to the exact inputs', async ctx => {
  const r=repo(ctx), p=policy(), t=task(); t.level='V2';
  p.checks.push(check('build'),check('types'),...['unit','regression','integration','contract','negative'].map(tapCheck));
  const key=generateKeyPairSync('ed25519');
  p.reviewers=[{id:'alice',role:'reviewer',publicKey:key.publicKey.export({type:'spki',format:'pem'})}];
  assert.match((await run(r,p,t)).blockers[0],/attestation missing/);
  const binding={base:r.base,candidate:r.candidate,policySha256:sha256(JSON.stringify(p)),taskSha256:sha256(JSON.stringify(t))};
  const signature=sign(null,Buffer.from(reviewPayload(binding,'alice','reviewer')),key.privateKey).toString('base64');
  const result=await run(r,p,t,[{reviewer:'alice',signature}]);
  assert.equal(result.status,'PASSED',JSON.stringify(result.blockers));
  assert.equal(result.checks.filter(c=>c.counts?.pass===1).length,5);
  const stale=await run(r,p,{...t,id:'other-task'},[{reviewer:'alice',signature}]);
  assert.match(stale.blockers[0],/invalid or stale/);
  const self=await run(r,p,{...t,implementer:'alice'},[{reviewer:'alice',signature}]);
  assert.match(self.blockers[0],/not independent/);
});
