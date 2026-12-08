import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseJSON, readOutside, sha256 } from '../policy.mjs';
import { version } from '../verify.mjs';

const maxInput = 16 * 1024 * 1024;

/** Strict option parsing shared by the improvement commands; a repeated single-valued option is an error. */
export function parseCommand(raw, { strings = [], booleans = [], repeated = [], positionals = false }) {
  const options = Object.fromEntries([
    ...strings.map(name => [name, { type: 'string', multiple: repeated.includes(name) }]),
    ...booleans.map(name => [name, { type: 'boolean' }]),
  ]);
  const { values, tokens, positionals: rest } = parseArgs({ args: raw, options, tokens: true, strict: true, allowPositionals: positionals });
  const seen = new Set();
  for (const { kind, name } of tokens) {
    if (kind !== 'option') continue;
    if (seen.has(name) && !repeated.includes(name)) throw new Error(`duplicate option --${name}`);
    seen.add(name);
  }
  return { values, positionals: rest };
}

export function requireOptions(values, names) {
  const missing = names.filter(name => values[name] === undefined || values[name] === '');
  if (missing.length) throw new Error(missing.map(name => `missing --${name}`).join('; '));
}

/**
 * Read a JSON input file. With a workspace it must lie outside it, like every other external
 * input, so a candidate cannot plant its own evidence.
 */
export function readJSONInput(file, { cwd } = {}) {
  let bytes;
  if (cwd) bytes = readOutside(cwd, file, maxInput).bytes;
  else {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > maxInput) throw new Error(`${file}: input must be a regular file within 16 MiB`);
    bytes = readFileSync(file);
  }
  return { record: parseJSON(bytes), bytes, sha256: sha256(bytes), where: resolve(file) };
}

/** Read every named JSON file, collecting a reason for each one that cannot be read instead of stopping at the first. */
export function readJSONInputs(files, options) {
  const inputs = [], reasons = [];
  for (const file of files) {
    try { inputs.push(readJSONInput(file, options)); }
    catch (error) { reasons.push({ code: 'INVALID_INPUT', detail: `${file}: ${error.message}` }); }
  }
  return { inputs, reasons };
}

export function invalidInput(kind, error) {
  return { value: { schemaVersion: 1, kind, vstack: version, reasons: [{ code: 'INVALID_INPUT', detail: error instanceof Error ? error.message : String(error) }] }, exitCode: 2 };
}
