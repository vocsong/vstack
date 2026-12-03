import { NotImplementedError } from './exit.mjs';

export function carryForward(reports, check, fp, { policy }) {
  if (reports.length) throw new NotImplementedError('carryForward');
  return null;
}
