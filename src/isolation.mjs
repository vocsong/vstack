// Linux pilot. Only the controller chooses the image; neither tasks nor policies can opt out.
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git } from './git.mjs';

export const imageId = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const docker = '/usr/bin/docker';
const daemon = '--host=unix:///var/run/docker.sock';

/** Build a committed-only input. Never share the working tree, Git config, or verifier home. */
export function bundleForChecks(cwd, tmpDir) {
  const path = join(tmpDir, 'source.bundle');
  git(cwd, 'bundle', 'create', path, 'HEAD');
  chmodSync(path, 0o444);
  return path;
}

// This constant runs inside the container. All controller values and check arguments are
// separate argv entries. Replace the launcher with the check; its exit is Docker's exit.
const boot = `
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const [base, candidate, ...args] = process.argv.slice(1);
const git = (...argv) => execFileSync('git', argv, {encoding:'utf8'}).trim();
if (typeof process.execve !== 'function') throw new Error('Node 22.15+ required');
const work = fs.mkdtempSync('/tmp/vstack-check-');
process.chdir(work);
git('init','-q');
git('fetch','-q','/vstack-source.bundle','HEAD');
if (git('rev-parse','FETCH_HEAD') !== candidate) throw new Error('wrong candidate');
git('checkout','--detach','-q',candidate);
if (process.env.VSTACK_BASE_REF) git('update-ref','refs/remotes/origin/'+process.env.VSTACK_BASE_REF,base);
if (fs.existsSync('/opt/base/node_modules')) {
  if (fs.existsSync('node_modules') || fs.lstatSync('node_modules',{throwIfNoEntry:false})) throw new Error('dependency collision');
  execFileSync('cp',['-R','/opt/base/node_modules',work]);
}
process.execve(process.execPath,[process.execPath,...args],process.env);
`;

/** Construct only an argv launch; do not forward credentials or remote Docker settings. */
export function isolatedLaunch({ isolationImage, bundle, base, candidate, reportPath, argv }) {
  if (!imageId(isolationImage) || argv[0] !== 'node' || !bundle || !base || !candidate ||
      [bundle, reportPath].some(path => path && /[,"\r\n]/.test(path))) throw new Error('unsupported isolation request');
  // A host Docker config can inject proxy credentials even when networking is off.
  // The verifier deletes this private directory together with the input bundle.
  const env = { PATH: '/usr/bin:/bin', DOCKER_CONFIG: mkdtempSync(join(dirname(bundle), 'docker-')) };
  const name = `vstack-${randomUUID()}`;
  const mounts = [`--mount=type=bind,src=${bundle},dst=/vstack-source.bundle,readonly`];
  if (reportPath) {
    // The verifier owns the enclosing 0700 directory. Only a fresh file, not its parent,
    // is mounted. A missing write leaves an empty file and fails the normal report parser.
    writeFileSync(reportPath, '', { flag: 'wx' });
    chmodSync(reportPath, 0o666);
    mounts.push(`--mount=type=bind,src=${reportPath},dst=/vstack-report`);
  }
  const args = argv.slice(1).map(arg => arg === '{npm}' ? '/usr/local/lib/node_modules/npm/bin/npm-cli.js'
    : arg.replaceAll('{report}', '/vstack-report'));
  return { command: docker, env, args: [daemon, 'run', '--rm', '--pull=never', `--name=${name}`, '--init',
    '--env=CI=true', '--env=NO_COLOR=1', '--env=GIT_NO_REPLACE_OBJECTS=1',
    '--network=none', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=1000:1000',
    '--pids-limit=512', '--memory=8g', '--cpus=2', ...mounts, '--entrypoint=/usr/local/bin/node',
    isolationImage, '-e', boot, '--', base, candidate, ...args],
    stop() { spawnSync(docker, [daemon, 'rm', '--force', name], {env, stdio:'ignore', timeout:5000}); } };
}
