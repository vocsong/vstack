import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { captureGitState, git, GitGuardError, patchId, readBlob, recheckGitState, snapshot, treeEntry, withGitRun, workspaceRoot } from './git.mjs';
import { InputError, loadPolicy, outsideDirectory, parseJSON, readOutside, repoPolicyPath, requireOutside, selectPolicySource, sha256, validatePolicy } from './policy.mjs';
import { loadTask } from './task.mjs';
import { noHostedCi, pathViolations, plan as makePlan, profileFields } from './plan.mjs';
import { discoverStarter, starterTask } from './starter.mjs';
import { fingerprintCheck } from './fingerprint.mjs';
import { carryForward } from './carry.mjs';
import { executeCheck } from './runner.mjs';
import { imageId, bundleForChecks } from './isolation.mjs';
import { compareInventory } from './inventory.mjs';
import { canonicalJSON, signReport, verifyAttestations } from './attest.mjs';
import { advisoryReasonCodes, decide } from './gate.mjs';
import { exitCodes, hookReason } from './exit.mjs';

export const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const emptyPlan = () => ({ checks: [], rules: [], approvals: [], reviews: [], criteria: [], violations: [], errors: [], hostedCi: noHostedCi() });
const generatedInput = (key, value) => {
  const bytes = Buffer.from(canonicalJSON(value));
  return { [key]: value, bytes, sha256: sha256(bytes) };
};

function repoPolicyChange(cwd, base, candidate, path) {
  try {
    const before = treeEntry(cwd, base, path), after = treeEntry(cwd, candidate, path);
    if (before?.blob === after?.blob && before?.mode === after?.mode) return null;
    const policyAt = (commit, entry) => {
      if (!entry) return null;
      const { bytes } = readBlob(cwd, commit, path);
      if (bytes.length > 256 * 1024) throw new Error('large advisory input');
      const value = parseJSON(bytes);
      // A numeric version change is itself a proposal; the remaining shape must
      // still be recognizable as a v2 policy. The applied policy is validated as-is.
      if (!Number.isSafeInteger(value?.version) || validatePolicy({ ...value, version: 2 }).length) {
        throw new Error('invalid advisory input');
      }
      return value;
    };
    return { base: policyAt(base, before), candidate: policyAt(candidate, after) };
  } catch {
    return { unavailable: 'Could not summarize repo policy edits; applied policy is unchanged' };
  }
}

/** Load pinned inputs independently, then bind and plan the exact committed candidate. */
export function preparePlan(options) { return withGitRun(() => prepare(options)); }

async function prepare(options) {
  const { base, candidate } = options;
  const reasons = [];
  const collect = (code, action) => {
    try { return action(); }
    catch (error) {
      if (error instanceof GitGuardError) reasons.push(hookReason(error, 'prepare'));
      else reasons.push(...(error instanceof InputError ? error.reasons : [{ code, detail: error.message }]));
      return undefined;
    }
  };
  const cwd = collect('INVALID_WORKSPACE', () => {
    const root = workspaceRoot(options.cwd);
    if (!/^\r?\n$/.test(git(root, 'rev-parse', '--show-prefix').toString())) throw new Error('workspace must be the Git repository root');
    return root;
  });
  const binding = { base: base ?? null, candidate: candidate ?? null, patchId: null, policySha256: null, taskSha256: null };
  if (!cwd) return { reasons, binding, profile: 'unknown' };
  const policyOptions = { ...options, cwd, allowStarter: options.allowStarter === true };
  const source = collect('INVALID_POLICY', () => selectPolicySource(policyOptions));
  let policyInput = source && collect('INVALID_POLICY', () => loadPolicy(policyOptions, source));
  const profile = !source ? 'unknown' : source.mode === 'starter' ? 'starter' : 'project';
  const paths = collect('INVALID_CANDIDATE', () => snapshot(cwd, base, candidate));
  reasons.push(...profileFields(profile).reasons);
  const discovery = policyInput && profile === 'starter' && paths ?
    collect('INVALID_INPUT', () => discoverStarter(cwd, base, candidate)) : undefined;
  if (discovery) {
    reasons.push(...discovery.reasons);
    policyInput = { ...policyInput, ...generatedInput('policy', { ...policyInput.policy, checks: discovery.checks }) };
  }
  const synthesize = policyInput && profile === 'starter' && options.taskFile === undefined && options.taskSha256 === undefined;
  const taskInput = synthesize ? paths && generatedInput('task', starterTask(policyInput.policy.checks)) :
    collect('INVALID_TASK', () => loadTask({ ...options, cwd }));
  binding.policySha256 = policyInput?.sha256 ?? null;
  binding.taskSha256 = taskInput?.sha256 ?? null;
  const prepared = { cwd, reasons, binding, paths, policyInput, taskInput, profile, missingTools: discovery?.missingTools };
  if (!paths || !policyInput) return prepared;
  if (!taskInput) return { ...prepared, plan: { ...emptyPlan(), violations: pathViolations(policyInput.policy, paths) } };
  try { binding.patchId = await patchId(cwd, base, candidate); }
  catch (error) { reasons.push({ code: 'INVALID_CANDIDATE', detail: error.message }); }
  const p = makePlan({ policy: policyInput.policy, task: taskInput.task, paths, available: options.available, profile,
    candidatePolicy: repoPolicyChange(cwd, base, candidate, options.policyFromBase ?? repoPolicyPath) });
  return { ...prepared, plan: p };
}

function commandEnv() {
  const env = { CI: 'true', NO_COLOR: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'PATHEXT', 'HOME', 'USERPROFILE']) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  return env;
}

function attestationsFor(envelopes, accepted) {
  const available = [...accepted];
  return envelopes.map(envelope => {
    const keyId = typeof envelope?.keyId === 'string' ? envelope.keyId : null;
    const type = typeof envelope?.payload?.type === 'string' ? envelope.payload.type : null;
    const i = available.findIndex(a => a.keyId === keyId && a.type === type && canonicalJSON(a.payload) === canonicalJSON(envelope.payload));
    if (i >= 0) available.splice(i, 1);
    return { type, keyId, accepted: i >= 0, ...(i < 0 ? { reason: 'Attestation not accepted; see report reasons' } : {}) };
  });
}

export function blankReport() {
  return { schemaVersion: 2, vstack: version, binding: null, policySource: null,
    runtime: { node: process.version, platform: process.platform, arch: process.arch, git: null },
    startedAt: new Date().toISOString(), finishedAt: null, level: null, paths: [],
    plan: { checks: [], rules: [], approvals: [], reviews: [] }, proposals: null, hostedCi: noHostedCi(),
    checks: [], criteria: [], attestations: [], outcome: 'BLOCKED', ...profileFields('unknown') };
}

/** Verify one candidate without letting unsigned or unavailable evidence authorize a pass. */
export function verifyCandidate(options) { return withGitRun(cleanup => verify(options, cleanup)); }

async function verify(options, cleanupGitHome) {
  const report = blankReport();
  const reasons = [];
  let p = emptyPlan(), accepted = [], signing, tmpDir;
  const hookFailed = (error, name, check) => reasons.push(hookReason(error, name, check));
  try {
    const prepared = await prepare(options);
    const { cwd, binding, paths, policyInput, taskInput } = prepared;
    reasons.push(...prepared.reasons);
    report.profile = prepared.profile;
    report.advisory = prepared.profile === 'starter';
    p = prepared.plan ?? p;
    const { base, candidate } = binding;
    report.binding = binding;
    report.paths = paths ?? [];
    report.policySource = policyInput?.source ?? null;
    report.level = p.level ?? null;
    report.hostedCi = p.hostedCi;
    report.proposals = p.proposals ?? null;
    report.plan = { checks: p.checks, rules: p.rules, approvals: p.approvals, reviews: p.reviews };
    const runtime = report.runtime;
    const { isolationImage } = options;
    if (isolationImage !== undefined) {
      if (!imageId(isolationImage) || process.platform !== 'linux' || p.checks.some(c => c.inventory === 'baseline')) {
        reasons.push({ code: 'INVALID_INPUT', detail: 'Isolation needs Linux, a local image ID and no baseline inventory checks' });
      } else runtime.isolationImage = isolationImage;
    }
    const policy = policyInput?.policy, task = taskInput?.task;
    if (cwd) {
      const input = (label, load) => {
        try { return load(); }
        catch (error) { reasons.push({ code: 'INVALID_INPUT', detail: `${label}: ${error.message}` }); }
      };
      const envelopes = (options.attestations ?? []).flatMap((file, i) => input(`attestations[${i}]`, () => {
        const parsed = parseJSON(readOutside(cwd, file).bytes);
        return Array.isArray(parsed) ? parsed : [parsed];
      }) ?? []);
      const carries = (options.carry ?? []).flatMap((file, i) => input(`carry[${i}]`, () => [parseJSON(readOutside(cwd, file, 16 * 1024 * 1024).bytes)]) ?? []);
      const logsDir = options.logsDir === undefined ? undefined : input('logs', () => outsideDirectory(cwd, options.logsDir));
      if (options.runnerKey !== undefined || options.runnerKeyId !== undefined) {
        signing = input('runner key', () => {
          if (!options.runnerKey || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(options.runnerKeyId ?? '')) {
            throw new Error('provide both --runner-key and a valid --runner-key-id');
          }
          const key = createPrivateKey(readOutside(cwd, options.runnerKey).bytes);
          if (key.asymmetricKeyType !== 'ed25519') throw new Error('runner key must be Ed25519');
          const entry = policy?.keys?.find(entry => entry.id === options.runnerKeyId && entry.roles.includes('runner'));
          if (!entry || !createPublicKey(key).equals(createPublicKey(entry.publicKey))) {
            reasons.push({ code: 'RUNNER_KEY_MISMATCH', detail: 'runner key must match an allowlisted runner in the applied policy' });
            return undefined;
          }
          return { key, keyId: options.runnerKeyId };
        });
      }
      runtime.git = git(cwd, '--version').toString().trim();
      let runnable = Boolean(prepared.plan) && reasons.every(reason => advisoryReasonCodes.has(reason.code)) && !p.violations.length && !p.errors.length;
      let gitState;
      if (runnable) {
        try {
          try {
            const tmpRoot = workspaceRoot(tmpdir());
            // Do not create runtime artifacts inside the candidate, even with an overridden TEMP.
            requireOutside(cwd, tmpRoot);
            tmpDir = mkdtempSync(join(tmpRoot, 'vstack-'));
          } catch (error) {
            throw new GitGuardError(`cannot create verifier temporary directory: ${error.message}`, { cause: error });
          }
          gitState = captureGitState(cwd, candidate, tmpDir);
        }
        catch (error) {
          if (error instanceof GitGuardError) hookFailed(error, 'captureGitState');
          else reasons.push({ code: 'INVALID_CANDIDATE', detail: `cannot establish candidate Git state: ${error.message}` });
          report.checks = p.checks.map(({ id, kinds, source }) => ({ id, kinds, source,
            status: 'NOT_RUN', definitionSha256: null, inputsSha256: null }));
          runnable = false;
        }
      }
      if (runnable) {
        const env = commandEnv();
        const runnerOptions = { cwd, tmpDir, logsDir, env, runtime, signal: options.signal, isolationImage, base, candidate };
        if (isolationImage !== undefined && options.execute !== false) {
          runnerOptions.bundle = bundleForChecks(cwd, tmpDir);
        }
        for (const check of p.checks) {
          if (options.signal?.aborted) runnable = false;
          const { requiresAttestation, ...definition } = check;
          const identity = { id: check.id, kinds: check.kinds, source: check.source };
          let fp;
          try { fp = fingerprintCheck(definition, { cwd, candidate, runtime }); }
          catch (error) {
            hookFailed(error, 'fingerprintCheck', check.id);
            report.checks.push({ ...identity, status: 'NOT_RUN', definitionSha256: null, inputsSha256: null });
            continue;
          }
          let result;
          if (runnable) {
            try {
              const { carryReasons = [], ...carried } = carryForward(carries, check, fp, { policy, binding }) ?? {};
              reasons.push(...carryReasons);
              if (carried.status && (carried.status === 'PASS' || options.execute === false)) result = carried;
            } catch (error) { hookFailed(error, 'carryForward', check.id); }
          }
          const missingTool = prepared.missingTools?.get(check.id);
          if (!result && runnable && options.execute !== false && check.source === 'run' && !requiresAttestation && missingTool) {
            result = { ...identity, status: 'ERROR', reason: 'STARTER_TOOL_MISSING', detail: missingTool };
          }
          if (!result && runnable && options.execute !== false && check.source === 'run' && !requiresAttestation) {
            try { result = await executeCheck(check, runnerOptions); }
            catch (error) { hookFailed(error, 'executeCheck', check.id); }
            try {
              recheckGitState(cwd, gitState, candidate, tmpDir);
              if (canonicalJSON(snapshot(cwd, base, candidate)) !== canonicalJSON(paths)) throw new Error('paths differ');
            } catch (error) {
              if (error instanceof GitGuardError) {
                hookFailed(error, 'recheckGitState', check.id);
                result = { ...identity, status: 'ERROR', reason: 'INTERNAL_ERROR' };
              } else {
                reasons.push({ code: 'CANDIDATE_CHANGED', detail: `candidate changed during checks: ${error.message}`, check: check.id });
                result = { ...identity, status: 'BLOCKED', reason: 'CANDIDATE_CHANGED' };
              }
              runnable = false;
            }
          }
          result = { ...(result ?? { ...identity, status: 'NOT_RUN' }), ...fp };
          report.checks.push(result);
          if (runnable && !options.signal?.aborted && options.execute !== false && check.inventory === 'baseline') {
            const runCheck = (baselineCheck, context) => executeCheck(baselineCheck, {
              ...runnerOptions, ...(typeof context === 'string' ? { cwd: context } : context),
            });
            try {
              reasons.push(...await compareInventory(check, { cwd, base, candidate, task, tmpDir, logsDir, runCheck }, result));
              if (result.reason === 'CANDIDATE_CHANGED' || result.reason === 'INTERNAL_ERROR') runnable = false;
            }
            catch (error) { hookFailed(error, 'compareInventory', check.id); }
          }
        }
      }
      if (taskInput && prepared.plan) {
        try {
          const fingerprints = new Map(report.checks.map(result => [result.id, result]));
          const verified = verifyAttestations(envelopes, { policy, task, binding, plan: { ...p, fingerprints } });
          accepted = verified.accepted;
          reasons.push(...verified.reasons);
          const evidence = new Map(), waivers = new Map();
          for (const { type, payload } of accepted) {
            if (type === 'waiver') waivers.set(payload.check, payload);
            if (type === 'evidence' && (!evidence.has(payload.check) || payload.status === 'FAIL')) evidence.set(payload.check, payload);
          }
          const inventoryChecks = new Map(p.checks.filter(check => check.inventory === 'baseline').map(check => [check.id, check]));
          report.checks = report.checks.map(result => {
            const waiver = waivers.get(result.id);
            const attested = evidence.get(result.id);
            const inventory = inventoryChecks.get(result.id);
            if (inventory) {
              const ran = result.source === 'run' && result.status !== 'NOT_RUN';
              if (ran && attested?.status === 'FAIL') {
                const detail = `Accepted FAIL evidence: ${attested.ref}`;
                reasons.push({ code: 'CHECK_FAILED', detail, check: result.id });
                if (result.status === 'FAIL') return result;
                const previous = result.status === 'PASS' ? '' : [result.status, result.reason, result.detail].filter(Boolean).join(': ');
                return { ...result, status: 'FAIL', reason: 'CHECK_FAILED', detail: [detail, previous].filter(Boolean).join('; ') };
              }
              if (result.status === 'BLOCKED' || result.reason === 'INTERNAL_ERROR' ||
                  ['TEST_REMOVED', 'TEST_SUPPRESSED'].includes(result.reason)) return result;
              const fromEvidence = attested && !ran;
              if (inventory.requiresAttestation || inventory.source === 'attested' ||
                  (fromEvidence && (result.source !== 'carried' || attested.status === 'FAIL')) ||
                  (waiver && options.execute === false && result.source !== 'carried')) {
                const code = 'INVENTORY_BASELINE_UNAVAILABLE';
                reasons.push({ code, detail: 'Baseline inventory requires a vstack run or a same-base, same-task carried result', check: result.id });
                return { ...result, status: 'BLOCKED', reason: code };
              }
              if (result.source === 'carried' || (ran && !waiver)) return result;
            }
            if (waiver) {
              if (result.source === 'run' && ['FAIL', 'ERROR'].includes(result.status)) {
                const unavailable = reasons.find(reason => reason.check === result.id && reason.code === 'INVENTORY_BASELINE_UNAVAILABLE');
                if (unavailable) {
                  const original = [result.status, result.reason, result.detail].filter(Boolean).join(': ');
                  unavailable.detail = `${unavailable.detail}; candidate result: ${original}`;
                  return { ...result, status: 'BLOCKED', reason: unavailable.code, detail: unavailable.detail };
                }
              }
              return { ...result, status: 'WAIVED', reason: waiver.reason };
            }
            // An attested PASS cannot hide a failure observed in this run.
            if (!attested || (attested.status === 'PASS' && ['FAIL', 'ERROR'].includes(result.status)) || result.status === 'BLOCKED') return result;
            const { id, kinds, definitionSha256, inputsSha256 } = result;
            return { id, kinds, definitionSha256, inputsSha256, source: 'attested', status: attested.status,
              ...(attested.counts ? { counts: attested.counts } : {}) };
          });
        } catch (error) { hookFailed(error, 'verifyAttestations'); }
      }
      // Match each accepted payload by identity, not by the claims of another envelope.
      const byPayload = new Map(accepted.map(item => [item.payload, item]));
      report.attestations = envelopes.flatMap(envelope => {
        const item = byPayload.get(envelope?.payload);
        return attestationsFor([envelope], item ? [item] : []);
      });
    }
  } catch (error) { hookFailed(error, 'verify'); }
  finally {
    if (tmpDir) {
      try { rmSync(tmpDir, { recursive: true, force: true }); }
      catch (error) { hookFailed(error, 'cleanup'); }
    }
    try { cleanupGitHome(); }
    catch (error) { hookFailed(error, 'cleanup'); }
  }
  report.finishedAt = new Date().toISOString();
  const applyDecision = () => {
    try {
      const decision = decide({ plan: p, results: report.checks, attestations: accepted, reasons });
      const { exitCode, ...fields } = decision;
      Object.assign(report, fields);
    } catch (error) {
      const reason = hookReason(error, 'decide');
      report.outcome = p.violations.length ? 'POLICY_VIOLATION' : reason.code === 'NOT_IMPLEMENTED' ? 'BLOCKED' : 'ERROR';
      report.reasons = [...reasons, ...p.violations, ...p.errors, reason];
    }
  };
  applyDecision();
  if (signing) {
    try { return signReport(report, signing); }
    catch (error) { hookFailed(error, 'signReport'); applyDecision(); }
  }
  return report;
}

export function reportExitCode(report) { return exitCodes[report.outcome]; }
