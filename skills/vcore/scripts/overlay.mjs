import { spawnSync } from 'node:child_process';
import { statSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const rootFiles = ['feature-map.md', 'standards.md', 'merge.md'];
const sections = ['formal', 'notes', 'overrides'];
const stat = path => statSync(path, { throwIfNoEntry: false });
const legacy = dir => join(dir, '.vocs', 'playbooks');

function hasMarkdown(dir) {
  if (!stat(dir)?.isDirectory()) return false;
  return readdirSync(dir, { withFileTypes: true }).some(entry => {
    const target = join(dir, entry.name);
    return entry.isDirectory() ? hasMarkdown(target) : entry.name.endsWith('.md') && stat(target)?.isFile();
  });
}

const hasOverlay = dir => rootFiles.some(file => stat(join(dir, file))?.isFile()) ||
  sections.some(section => hasMarkdown(join(dir, section)));
const git = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', windowsHide: true });
const repo = realpathSync.native(git.status === 0 ? git.stdout.trimEnd() : process.cwd());

function selectOverlay(root) {
  const modern = join(root, '.vstack');
  const fallback = legacy(root);
  if (!hasOverlay(modern)) return fallback;
  if (hasOverlay(fallback)) {
    console.warn(`Warning: both ${modern} and ${fallback} contain overlay files; using ${modern}.`);
    const legacyMerge = join(fallback, 'merge.md');
    if (stat(legacyMerge)?.isFile() && !stat(join(modern, 'merge.md'))?.isFile()) {
      console.warn(`Legacy merge holds still apply: read ${legacyMerge}; hold if it cannot be evaluated.`);
    }
  }
  return modern;
}

const dirs = [selectOverlay(homedir()), selectOverlay(repo)];
console.log(JSON.stringify(dirs.filter(dir => stat(dir)?.isDirectory())));
