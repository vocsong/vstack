import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const modernState = '.vstack-state';
export const legacyState = '.vocs-code/playbooks';
const gitCommon = cwd => execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
  cwd, encoding: 'utf8', windowsHide: true,
}).trim();

export function checkoutForState(state) {
  const name = basename(state);
  return (process.platform === 'win32' ? name.toLowerCase() : name) === modernState
    ? dirname(state) : dirname(dirname(state));
}

export function excludeState(common, name) {
  const file = join(common, 'info', 'exclude');
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    mkdirSync(dirname(file), { recursive: true });
  }
  const pattern = `${name}/`;
  if (!text.split(/\r?\n/).includes(pattern)) {
    appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}${pattern}\n`);
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return pathToFileURL(resolve(process.argv[1])).href === import.meta.url; }
})();

if (isDirectRun) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--prepare')) {
    throw new Error('Usage: node state.mjs [--prepare]');
  }
  const common = gitCommon(process.cwd());
  const main = dirname(common);
  const modern = join(main, modernState);
  const legacy = join(main, legacyState);
  const name = !statSync(modern, { throwIfNoEntry: false }) && statSync(legacy, { throwIfNoEntry: false })?.isDirectory()
    ? legacyState : modernState;
  if (args.length) excludeState(common, name);
  console.log(join(main, name));
}
