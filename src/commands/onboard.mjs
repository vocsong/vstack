import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { exitCodes } from '../exit.mjs';
import { discoverRepo } from '../onboard/discover.mjs';
import { buildPolicy, defaultsFor, grillQuestions, PRESETS } from '../onboard/presets.mjs';
import { renderOverlay } from '../onboard/render.mjs';
import { resolveEffectivePolicy, wireProject } from '../onboard/wire.mjs';
import { proveOnboarding } from '../onboard/prove.mjs';

const stringOpts = ['workspace', 'preset', 'merge-policy', 'hosted-ci', 'state-root', 'base-repository', 'base-ref', 'vstack-version', 'vstack-integrity', 'logs'];
const boolOpts = ['defaults', 'prove', 'dry-run', 'force', 'no-workflow', 'questions'];
const options = {
  ...Object.fromEntries(stringOpts.map(name => [name, { type: 'string' }])),
  ...Object.fromEntries(boolOpts.map(name => [name, { type: 'boolean' }])),
};

export default async function run(raw) {
  try {
    const { values: v } = parseArgs({ args: raw, options, strict: true });
    if (!v.workspace) throw new Error('missing --workspace');
    if (v.preset !== undefined && !PRESETS.includes(v.preset)) {
      throw new Error(`--preset must be one of: ${PRESETS.join(', ')}`);
    }
    if (v['merge-policy'] !== undefined && !['hold', 'auto'].includes(v['merge-policy'])) {
      throw new Error('--merge-policy must be hold or auto');
    }
    if (v['hosted-ci'] !== undefined && !['none', 'suggested', 'required'].includes(v['hosted-ci'])) {
      throw new Error('--hosted-ci must be none, suggested, or required');
    }

    const discovery = discoverRepo(v.workspace);
    const questions = grillQuestions(discovery);
    if (v.questions) {
      return { value: { discovery, questions }, exitCode: exitCodes.PASS };
    }
    if (!v.defaults && v.preset === undefined) {
      throw new Error('pass --questions for interactive grilling, --defaults for unattended onboarding, or explicit --preset');
    }

    const overrides = {
      ...(v.preset !== undefined ? { preset: v.preset } : {}),
      ...(v['merge-policy'] !== undefined ? { mergePolicy: v['merge-policy'] } : {}),
      ...(v['hosted-ci'] !== undefined ? { hostedCi: v['hosted-ci'] } : {}),
      ...(v['no-workflow'] ? { installWorkflow: false } : {}),
    };
    const { answers, defaultsTaken } = defaultsFor(discovery, overrides);
    const generatedPolicy = buildPolicy(discovery, answers);
    const { policy: effectivePolicy } = resolveEffectivePolicy(v.workspace, generatedPolicy, { force: Boolean(v.force) });
    const overlay = renderOverlay(discovery, answers, effectivePolicy, defaultsTaken);

    const wired = wireProject({
      workspace: v.workspace,
      discovery,
      answers,
      policy: effectivePolicy,
      overlay,
      stateRoot: v['state-root'],
      baseRepository: v['base-repository'],
      baseRef: v['base-ref'],
      vstackVersion: v['vstack-version'],
      vstackIntegrity: v['vstack-integrity'],
      force: Boolean(v.force),
      dryRun: Boolean(v['dry-run']),
    });

    let proof = null;
    if (v.prove && !v['dry-run']) {
      const logsDir = v.logs ?? (v['state-root'] ? join(v['state-root'], 'onboard-logs') : null);
      if (!logsDir) throw new Error('--prove requires --logs DIR or --state-root DIR outside the workspace');
      proof = await proveOnboarding({
        workspace: v.workspace,
        policy: wired.effectivePolicy,
        logsDir,
        controllerConfigPath: wired.controllerConfigPath,
      });
    }

    const ok = proof ? proof.ok : true;
    return {
      value: {
        ok,
        unattended: Boolean(v.defaults),
        discovery,
        questions,
        answers,
        defaultsTaken,
        policy: wired.effectivePolicy,
        wired,
        warnings: wired.warnings,
        prBody: overlay.prBody,
        ...(proof ? { proof } : {}),
      },
      exitCode: ok ? exitCodes.PASS : exitCodes.FAIL,
    };
  } catch (error) {
    return {
      value: { ok: false, reasons: [{ code: 'INVALID_INPUT', detail: error.message }] },
      exitCode: exitCodes.BLOCKED,
    };
  }
}
