#!/usr/bin/env node
import { readFileSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createPrivateKey, sign } from 'node:crypto';
import { verifyCandidate, sha256, reviewPayload, outsideWorkspace } from '../src/core.mjs';

const usage = 'AEVF v0.1\n' +
  '  aevf verify --workspace PATH --base SHA --candidate SHA --policy FILE --policy-sha256 HASH --task FILE --task-sha256 HASH [--reviews FILE]\n' +
  '  aevf sign-review --base SHA --candidate SHA --policy-sha256 HASH --task-sha256 HASH --reviewer ID --role reviewer|approver --key FILE\n' +
  'Verify emits JSON on stdout. Exit codes: 0 PASSED, 1 FAILED, 2 BLOCKED, 3 ERROR.\n';
function read(path) {
  const s = statSync(path);
  if (!s.isFile() || s.size > 256 * 1024) throw new Error('input must be a regular file of at most 256 KiB');
  return readFileSync(path);
}
function pin(bytes, expected, name) {
  if (!/^[a-f0-9]{64}$/.test(expected) || sha256(bytes) !== expected) throw new Error(name + ' digest does not match the trusted pin');
}
function args(raw, required, optional = []) {
  const options = Object.fromEntries([...required,...optional].map(k => [k,{type:'string'}]));
  const { values, tokens } = parseArgs({args:raw,options,tokens:true});
  if (new Set(tokens.map(x => x.name)).size !== tokens.length) throw new Error('duplicate option');
  if (required.some(k => !values[k])) throw new Error('missing required option; run aevf --help');
  return values;
}
function print(value) { process.stdout.write(JSON.stringify(value,null,2) + '\n'); }
async function main() {
  const [op,...raw] = process.argv.slice(2);
  if (op === '--help' || op === '-h') { process.stdout.write(usage); return; }
  if (op === '--version') { process.stdout.write('0.1.0\n'); return; }
  if (op === 'verify') {
    const v = args(raw,['workspace','base','candidate','policy','policy-sha256','task','task-sha256'],['reviews']);
    if (!outsideWorkspace(v.workspace,v.policy) || !outsideWorkspace(v.workspace,v.task) ||
        (v.reviews && !outsideWorkspace(v.workspace,v.reviews))) throw new Error('policy, task and reviews must live outside the candidate working tree');
    const rawPolicy = read(v.policy), rawTask = read(v.task);
    pin(rawPolicy,v['policy-sha256'],'policy'); pin(rawTask,v['task-sha256'],'task');
    const report = await verifyCandidate({cwd:v.workspace,base:v.base,candidate:v.candidate,
      rawPolicy,rawTask,rawReviews:v.reviews ? read(v.reviews) : '[]'});
    print(report); process.exitCode = {PASSED:0,FAILED:1,BLOCKED:2,ERROR:3}[report.status]; return;
  }
  if (op === 'sign-review') {
    const v = args(raw,['base','candidate','policy-sha256','task-sha256','reviewer','role','key']);
    if (![v.base,v.candidate].every(s => /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(s)) ||
        v.base.length !== v.candidate.length ||
        ![v['policy-sha256'],v['task-sha256']].every(s => /^[a-f0-9]{64}$/.test(s)) ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(v.reviewer) ||
        !['reviewer','approver'].includes(v.role)) throw new Error('invalid review binding');
    const key = createPrivateKey(read(v.key));
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('only Ed25519 keys are supported');
    const binding = {base:v.base,candidate:v.candidate,policySha256:v['policy-sha256'],taskSha256:v['task-sha256']};
    print({reviewer:v.reviewer,signature:sign(null,Buffer.from(reviewPayload(binding,v.reviewer,v.role)),key).toString('base64')}); return;
  }
  throw new Error('unknown command; run aevf --help');
}
main().catch(e => {
  print({schemaVersion:1,status:'BLOCKED',blockers:[e.message]}); process.exitCode = 2;
});
