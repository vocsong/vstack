import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../src/policy.mjs';

const tmp = mkdtempSync(join(tmpdir(),'aevf-demo-'));
const cwd = join(tmp,'candidate');
mkdirSync(cwd);
const input = name => fileURLToPath(new URL(name,import.meta.url));
const git = (...args) => execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
try {
  git('init','-q'); git('config','core.autocrlf','false');
  git('config','user.email','demo@example.invalid'); git('config','user.name','AEVF Demo');
  writeFileSync(join(cwd,'guide.md'),'# Product\n'); git('add','.'); git('commit','-qm','Base');
  const base = git('rev-parse','HEAD');
  for (const [body,expected] of [['# Product\n\n## Quickstart\n',0],['# Product\n\nNo start section.\n',1]]) {
    writeFileSync(join(cwd,'guide.md'),body); git('add','.'); git('commit','-qm','Candidate guide');
    const policy = input('policy.json'), task = input('task.json');
    const result = spawnSync(process.execPath,[input('../bin/vstack.mjs'),'verify',
      '--workspace',cwd,'--base',base,'--candidate',git('rev-parse','HEAD'),
      '--policy',policy,'--policy-sha256',sha256(readFileSync(policy)),
      '--task',task,'--task-sha256',sha256(readFileSync(task))],{encoding:'utf8'});
    if (result.status !== expected) throw new Error('unexpected demo verdict: ' + result.stdout + result.stderr);
    console.log(result.stdout.trim());
  }
} finally {
  rmSync(tmp,{recursive:true,force:true});
}
