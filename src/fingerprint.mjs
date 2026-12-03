import { canonicalJSON } from './attest.mjs';
import { listTree } from './git.mjs';
import { matchGlob } from './glob.mjs';
import { sha256 } from './policy.mjs';

export function fingerprintCheck(check, { cwd, candidate, runtime }) {
  const definitionSha256 = sha256(canonicalJSON(check));
  const files = listTree(cwd, candidate).filter(({ path }) => (check.inputs ?? ['**']).some(glob => matchGlob(path, glob)));
  return { definitionSha256, inputsSha256: sha256(canonicalJSON({ definitionSha256, runtime, files })) };
}
