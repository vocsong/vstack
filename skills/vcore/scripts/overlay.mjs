import { statSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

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

const repo = resolve();
const home = homedir();
const personal = join(home, '.vstack');
const modern = join(repo, '.vstack');
const hasOverlay = rootFiles.some(file => stat(join(modern, file))?.isFile()) ||
  sections.some(section => hasMarkdown(join(modern, section)));
const dirs = [stat(personal) ? personal : legacy(home), hasOverlay ? modern : legacy(repo)];
console.log(JSON.stringify(dirs.filter(dir => stat(dir)?.isDirectory())));
