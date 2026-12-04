import { blankReport, reportExitCode, verifyCandidate } from '../verify.mjs';
import { parseOptions } from './verify.mjs';

export default async function run(raw) {
  let report;
  try {
    const options = parseOptions(raw, true, true);
    if (options.logsDir !== undefined) throw new Error('--logs is not supported by gate');
    report = await verifyCandidate({ ...options, execute: false });
  } catch (error) {
    report = blankReport();
    report.reasons.push({ code: 'INVALID_INPUT', detail: error.message });
    report.finishedAt = new Date().toISOString();
  }
  return { value: report, exitCode: reportExitCode(report) };
}
