import { preparePlan, version } from '../verify.mjs';
import { parseOptions } from './verify.mjs';

export default async function run(raw) {
  try {
    const prepared = await preparePlan(parseOptions(raw));
    const plan = prepared.plan;
    const errors = [...prepared.reasons, ...(plan?.errors ?? [])];
    const exitCode = plan?.violations.length ? 4 : errors.length ? 2 : 0;
    return { value: { schemaVersion: 2, vstack: version, ...plan, binding: prepared.binding,
      paths: prepared.paths ?? [], policySource: prepared.policyInput?.source ?? null, errors }, exitCode };
  } catch (error) {
    return { value: { schemaVersion: 2, vstack: version, errors: [{ code: 'INVALID_INPUT', detail: error.message }] }, exitCode: 2 };
  }
}
