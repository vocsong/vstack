import { parseArgs } from 'node:util';
import { imageId } from '../isolation.mjs';
import { blankReport, reportExitCode, verifyCandidate } from '../verify.mjs';

// Replay uses the strict default; verify/gate and plan opt into starter discovery.
export function parseOptions(raw, verification = false, allowStarter = false) {
  const common = ['workspace', 'base', 'candidate', 'policy-from-base', 'policy', 'policy-sha256', 'task', 'task-sha256', 'available'];
  const verifyOnly = ['isolation-image', 'logs', 'runner-key', 'runner-key-id', 'attestations', 'carry'];
  const repeated = new Set(['attestations', 'carry']);
  const options = Object.fromEntries([...common, ...(verification ? verifyOnly : [])].map(name =>
    [name, { type: 'string', multiple: repeated.has(name) }]));
  const { values: v, tokens } = parseArgs({ args: raw, options, tokens: true });
  const issues = [];
  const seen = new Set();
  for (const { name } of tokens) {
    if (seen.has(name) && !repeated.has(name)) issues.push(`duplicate option --${name}`);
    seen.add(name);
  }
  for (const name of ['workspace', 'base', 'candidate', ...(allowStarter ? [] : ['task', 'task-sha256'])]) {
    if (!v[name]) issues.push(`missing --${name}`);
  }
  const available = v.available === undefined ? undefined : v.available === '' ? [] : v.available.split(',');
  if (available?.some(item => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(item))) issues.push('invalid --available list');
  if (v['isolation-image'] !== undefined && !imageId(v['isolation-image'])) issues.push('invalid --isolation-image');
  if (issues.length) throw new Error(issues.join('; '));
  return { cwd: v.workspace, base: v.base, candidate: v.candidate, policyFile: v.policy, policySha256: v['policy-sha256'],
    policyFromBase: v['policy-from-base'], taskFile: v.task, taskSha256: v['task-sha256'], available, allowStarter,
    isolationImage: v['isolation-image'], attestations: v.attestations, carry: v.carry, logsDir: v.logs, runnerKey: v['runner-key'], runnerKeyId: v['runner-key-id'] };
}

export default async function run(raw, { signal } = {}) {
  let report;
  try { report = await verifyCandidate({ ...parseOptions(raw, true, true), signal }); }
  catch (error) {
    report = blankReport();
    report.reasons.push({ code: 'INVALID_INPUT', detail: error.message });
    report.finishedAt = new Date().toISOString();
  }
  return { value: report, exitCode: reportExitCode(report) };
}
