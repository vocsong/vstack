import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

function* modules(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* modules(path);
    else if (entry.isFile() && entry.name.endsWith('.mjs')) yield path;
  }
}
let count = 0;
for (const root of ['bin', 'src', 'scripts']) {
  for (const path of modules(fileURLToPath(new URL(`../${root}/`, import.meta.url)))) {
    const result = spawnSync(process.execPath, ['--check', path], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exitCode = 1;
    count++;
  }
}
if (!process.exitCode) console.log(`Syntax checked ${count} modules`);
