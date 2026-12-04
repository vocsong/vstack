import { preparePlan, version } from '../verify.mjs';
import { parseOptions } from './verify.mjs';
import { advisoryReasonCodes } from '../gate.mjs';
import { noHostedCi, profileFields } from '../plan.mjs';

export default async function run(raw) {
  try {
    const prepared = await preparePlan(parseOptions(raw, false, true));
    const plan = prepared.plan;
    const { profile, advisory } = profileFields(prepared.profile);
    const errors = [...prepared.reasons.filter(reason => !advisoryReasonCodes.has(reason.code)), ...(plan?.errors ?? [])];
    const violations = plan?.violations ?? [];
    const exitCode = violations.length ? 4 : errors.length ? 2 : 0;
    return { value: { schemaVersion: 2, vstack: version, profile, advisory, hostedCi: noHostedCi(), ...plan, binding: prepared.binding,
      paths: prepared.paths ?? [], policySource: prepared.policyInput?.source ?? null, errors,
      reasons: [...prepared.reasons, ...(plan?.errors ?? []), ...violations] }, exitCode };
  } catch (error) {
    const errors = [{ code: 'INVALID_INPUT', detail: error.message }];
    return { value: { schemaVersion: 2, vstack: version, ...profileFields('unknown'), hostedCi: noHostedCi(), errors, reasons: errors }, exitCode: 2 };
  }
}
