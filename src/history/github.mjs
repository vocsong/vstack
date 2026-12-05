import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { loadPolicy, repoPolicyPath, sha256 } from '../policy.mjs';
import { readBlob, treeEntry } from '../git.mjs';
import { completions, transact } from './store.mjs';
import { fail, HistoryError, json, project, publicLine, publicRows, same, shape } from './records.mjs';
import { revalidate } from './learning.mjs';

const historyPath = '.vstack/history.jsonl';
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const runnerEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_|^NODE_OPTIONS$|^GH_REPO$|^GH_HOST$/i.test(key))),
  GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_EDITOR: 'false', GH_PROMPT_DISABLED: '1' });
const held = (code, status = 'held') => ({ status, code });
function safeTool(path, cwd) {
  if (typeof path !== 'string' || !isAbsolute(path)) fail('UNTRUSTED_TOOL');
  const real = realpathSync.native(path);
  const rel = relative(cwd, real);
  if ((!isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel)) || !lstatSync(real).isFile()) fail('UNTRUSTED_TOOL');
  return real;
}
function contextFor(cwd, input) {
  shape(input, ['repository', 'remote', 'protectedBranch', 'git', 'gh']);
  const { repository, remote, protectedBranch } = input;
  if (typeof repository !== 'string' || !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(repository) ||
      typeof protectedBranch !== 'string' || !/^[a-z0-9][a-z0-9_.\/-]*$/i.test(protectedBranch) ||
      typeof remote !== 'string' || ![ `https://github.com/${repository}.git`, `git@github.com:${repository}.git` ].includes(remote) && !isAbsolute(remote)) fail('INVALID_DESTINATION');
  const git = safeTool(input.git, cwd), gh = safeTool(input.gh, cwd);
  // Local paths are useful to isolated operators and fixtures, never a repository-derived remote selector.
  return { repository, remote: isAbsolute(remote) ? realpathSync.native(remote) : remote, protectedBranch, git, gh };
}
function command(file, args, cwd, input, env = {}) {
  const p = spawnSync(file, args, { cwd, input, env: { ...runnerEnv(), ...env }, windowsHide: true,
    timeout: 30_000, maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  if (p.status !== 0 || p.error) fail('EXTERNAL_COMMAND_FAILED');
  return p.stdout;
}
function scratch(context, action) {
  const cwd = mkdtempSync(join(tmpdir(), 'vstack-history-git-'));
  const g = (args, input, env) => command(context.git, ['-c', 'core.hooksPath=' + join(cwd, 'no-hooks'),
    '-c', 'protocol.ext.allow=never', '-c', 'http.followRedirects=false', '-c', 'push.followTags=false',
    '-c', 'push.recurseSubmodules=no', ...args], cwd, input, env);
  const gh = (args, input) => {
    const script = context.gh.endsWith('.mjs');
    return json(command(script ? process.execPath : context.gh, [...(script ? [context.gh] : []), 'api', '--hostname', 'github.com', ...args], cwd, input), 'FORGE_RESPONSE_INVALID');
  };
  const branch = `refs/heads/${context.protectedBranch}`;
  const text = (...args) => g(args).toString().trim();
  function remoteRef(ref) {
    const result = text('ls-remote', '--refs', context.remote, ref);
    if (!result) return null;
    const [object, actual, extra] = result.split(/\s+/);
    if (extra || ref !== actual || !oid.test(object)) fail('REMOTE_REF_AMBIGUOUS');
    return object;
  }
  try {
    g(['check-ref-format', branch]);
    const config = g(['config', '--null', '--list']).toString().split('\0');
    if (config.some(item => {
      const newline = item.indexOf('\n');
      return newline >= 0 && /^url\..*\.(?:push)?insteadof$/i.test(item.slice(0, newline)) && context.remote.startsWith(item.slice(newline + 1));
    })) fail('REMOTE_REWRITTEN');
    const base = remoteRef(branch);
    if (!base) fail('PROTECTED_BASE_MISSING');
    g(['init', '--bare', `--object-format=${base.length === 40 ? 'sha1' : 'sha256'}`, '--template=']);
    if (text('ls-remote', '--get-url', context.remote) !== context.remote) fail('REMOTE_REWRITTEN');
    const fetchBase = () => {
      g(['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', context.remote, `${branch}:refs/vstack/readback`]);
      const object = text('rev-parse', 'refs/vstack/readback^{commit}');
      if (object !== remoteRef(branch)) fail('PROTECTED_BASE_MOVED');
      return object;
    };
    const current = fetchBase();
    if (base !== current) fail('PROTECTED_BASE_MOVED');
    const endpoint = `repos/${context.repository}`;
    const identity = () => {
      const repo = gh([endpoint]);
      const b = gh([`${endpoint}/branches/${encodeURIComponent(context.protectedBranch)}`]);
      if (repo?.full_name !== context.repository || repo.default_branch !== context.protectedBranch || b?.protected !== true || b.commit?.sha !== base ||
          (!isAbsolute(context.remote) && ![repo.clone_url, repo.ssh_url].includes(context.remote))) fail('DESTINATION_NOT_TRUSTED');
    };
    return action({ cwd, g, gh, text, endpoint, identity, base, branch, remoteRef });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}
function protectedPolicy(s, base = s.base) {
  try { return loadPolicy({ cwd: s.cwd, base }); }
  catch { return null; }
}
function notOnboarded(s) {
  const root = s.g(['ls-tree', '-z', '--name-only', s.base]).toString('latin1').split('\0');
  return held(root.some(p => p.toLowerCase() === '.vstack') ? 'INVALID_PROTECTED_POLICY' : 'ONBOARDING_REQUIRED', 'queued');
}
function contents(s, path) {
  const entry = treeEntry(s.cwd, s.base, path);
  if (!entry) return Buffer.alloc(0);
  if (entry.type !== 'blob' || entry.mode !== '100644') fail('PUBLIC_PATH_NOT_REGULAR');
  return readBlob(s.cwd, s.base, path).bytes;
}
function rowBytes(row) {
  const { version, run, outcome, ...input } = row;
  return publicLine(project(run, outcome, input));
}
function historyAt(s, rows) {
  const bytes = contents(s, historyPath), indexed = publicRows(bytes);
  const missing = [];
  for (const row of rows) {
    if (!indexed.has(row.run)) missing.push(row);
    else if (!same(indexed.get(row.run), row)) fail('PUBLIC_UUID_CONFLICT');
  }
  return { bytes, missing };
}
function build(s, d, bytes) {
  s.g(['read-tree', d.base]);
  const blob = s.g(['hash-object', '-w', '--stdin'], bytes).toString().trim();
  const mode = d.path === historyPath ? '100644' : treeEntry(s.cwd, d.base, d.path).mode;
  s.g(['update-index', '--add', '--cacheinfo', `${mode},${blob},${d.path}`]);
  const tree = s.text('write-tree');
  const date = `${d.date} +0000`;
  const candidate = s.g(['commit-tree', tree, '-p', d.base, '--no-gpg-sign', '-m', title(d), '-m', `vstack delivery ${d.id}`], undefined, {
    GIT_AUTHOR_NAME: 'vstack', GIT_AUTHOR_EMAIL: 'vstack@users.noreply.github.com', GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: 'vstack', GIT_COMMITTER_EMAIL: 'vstack@users.noreply.github.com', GIT_COMMITTER_DATE: date,
  }).toString().trim();
  if (!oid.test(candidate) || s.g(['diff', '--no-renames', '--name-only', '-z', d.base, candidate, '--']).toString() !== `${d.path}\0` ||
      !s.g(['cat-file', 'blob', `${candidate}:${d.path}`]).equals(bytes)) fail('CANDIDATE_DIFF_MISMATCH');
  return candidate;
}
const title = d => d.kind === 'history' ? 'Append redacted run summaries' : 'Require an existing verification check';
const body = d => `vstack delivery ${d.id}\n\n${d.kind === 'history' ? 'Redacted first-completion summaries.' : 'Add one existing verification check to a trusted rule. Normal proof and review are required.'}`;
const approvalFor = d => ({ delivery: d.id, repository: d.context.repository, remote: d.context.remote,
  protectedBranch: d.context.protectedBranch, branch: d.branch, base: d.base, candidate: d.candidate, contentDigest: d.contentDigest });
const summary = d => ({ status: d.status, kind: d.kind, approval: approvalFor(d), ...(d.code ? { code: d.code } : {}), ...(d.pr ? { pr: d.pr } : {}) });

export function pending(workspace, { context, batch } = {}) {
  if (!context) return transact(workspace, (_l, state) => ({ status: 'queued', count: completions(state).length,
    deliveries: state.deliveries.map(summary), batches: state.batches.map(({ id, status }) => ({ id, status })) }), { write: false });
  const dest = contextFor(workspace, context);
  return transact(workspace, (l, state, save) => {
    const kind = batch === undefined ? 'history' : 'proposal';
    const existing = state.deliveries.find(d => d.kind === kind && d.status !== 'landed' && (kind === 'history' || d.batch === batch));
    if (existing && !same(existing.context, dest)) fail('DESTINATION_CHANGED');
    return scratch(dest, s => {
      if (!protectedPolicy(s)) return notOnboarded(s);
      s.identity();
      if (existing) return summary(existing);
      const id = randomUUID();
      const d = { id, kind, context: dest, branch: `vstack/${kind}-${id}`, base: s.base, status: 'prepared',
        date: Math.floor(Date.now() / 1000), path: kind === 'history' ? historyPath : repoPolicyPath };
      let bytes;
      if (kind === 'history') {
        const rows = completions(state).map(entry => entry.result.public);
        const { bytes: before, missing } = historyAt(s, rows);
        if (!missing.length) return { status: rows.length ? 'landed' : 'queued', count: 0 };
        d.rows = missing;
        bytes = Buffer.concat([before, ...missing.map(rowBytes)]);
        publicRows(bytes);
      } else {
        const item = state.batches.find(item => item.id === batch);
        if (state.deliveries.some(d => d.kind === kind && d.batch === batch && d.status === 'landed')) fail('PROPOSAL_ALREADY_LANDED');
        if (!item?.proposal) fail('PROPOSAL_NOT_READY');
        if (!revalidate(l.cwd, s.base, item.proposal)) fail('PROPOSAL_STALE');
        d.batch = batch;
        d.proposal = item.proposal;
        bytes = Buffer.from(item.proposal.bytes);
      }
      d.contentDigest = sha256(bytes);
      d.candidate = build(s, d, bytes);
      if (s.remoteRef(s.branch) !== s.base) fail('PROTECTED_BASE_MOVED');
      state.deliveries.push(d);
      save();
      return summary(d);
    });
  });
}

function prs(s, d) {
  const owner = d.context.repository.split('/')[0];
  const query = `state=all&head=${encodeURIComponent(`${owner}:${d.branch}`)}&per_page=100`;
  const list = s.gh([`${s.endpoint}/pulls?${query}`]);
  if (!Array.isArray(list) || list.length > 1) fail('PR_AMBIGUOUS');
  if (!list.length) return null;
  const { number } = list[0] ?? {};
  if (!Number.isSafeInteger(number) || number < 1 || (d.pr && d.pr !== number)) fail('PR_AMBIGUOUS');
  const p = s.gh([`${s.endpoint}/pulls/${number}`]);
  if (p?.number !== number || p.head?.repo?.full_name !== d.context.repository || p.head.ref !== d.branch || p.head.sha !== d.candidate ||
      p.base?.repo?.full_name !== d.context.repository || p.base.ref !== d.context.protectedBranch || p.body !== body(d) || p.title !== title(d) ||
      !['open', 'closed'].includes(p.state) || typeof p.merged !== 'boolean') fail('PR_IDENTITY_MISMATCH');
  return p;
}
function readback(s, d, pr) {
  if (d.kind === 'history') {
    const { missing } = historyAt(s, d.rows);
    if (!missing.length) return true;
    if (missing.length !== d.rows.length) fail('PARTIAL_PUBLIC_DELIVERY');
  } else if (pr?.merged && pr.state === 'closed' && typeof pr.merge_commit_sha === 'string' && oid.test(pr.merge_commit_sha)) {
    if (s.text('merge-base', pr.merge_commit_sha, s.base) !== pr.merge_commit_sha) fail('PROPOSAL_READBACK_MISMATCH');
    return sha256(contents(s, d.path)) === d.contentDigest;
  }
  return false;
}

/** Operator approval binds this exact delivery; external calls occur outside the local writer lock. */
export function publish(workspace, { context, approval }) {
  const dest = contextFor(workspace, context);
  shape(approval, ['delivery', 'repository', 'remote', 'protectedBranch', 'branch', 'base', 'candidate', 'contentDigest']);
  const attempt = randomUUID();
  const delivery = transact(workspace, (_l, state, save) => {
    const d = state.deliveries.find(d => d.id === approval.delivery);
    if (!d || !same(approvalFor(d), approval) || !same(dest, d.context)) fail('APPROVAL_STALE');
    if (d.attempt) fail('DELIVERY_FENCED');
    if (d.status === 'landed') return structuredClone(d);
    d.attempt = attempt;
    if (d.status === 'prepared') d.status = 'claimed';
    save();
    return structuredClone(d);
  });
  if (delivery.status === 'landed') return summary(delivery);
  const update = (fields, final = false) => transact(workspace, (_l, state, save) => {
    const d = state.deliveries.find(d => d.id === delivery.id);
    if (d?.attempt !== attempt) fail('DELIVERY_FENCE_LOST');
    delete d.code;
    Object.assign(d, fields);
    if (final) delete d.attempt;
    save();
    return summary(d);
  });
  let effect = false;
  try {
    return scratch(dest, s => {
      const d = delivery;
      if (!protectedPolicy(s)) fail('INVALID_PROTECTED_POLICY');
      s.identity();
      const ref = `refs/heads/${d.branch}`;
      let remote = s.remoteRef(ref);
      if (remote && remote !== d.candidate) fail('FOREIGN_REMOTE_REF');
      let pr = prs(s, d);
      if (pr?.state === 'closed' && !pr.merged) fail('PR_CLOSED_UNMERGED');
      if (readback(s, d, pr)) return update({ status: 'landed', ...(pr ? { pr: pr.number } : {}) }, true);
      if (s.base !== d.base) fail('PROTECTED_BASE_MOVED');
      if (pr) {
        if (pr.state !== 'open' || remote !== d.candidate) fail('PR_READBACK_MISMATCH');
        return update({ status: 'opened', pr: pr.number }, true);
      }
      if (d.pr || d.prIntent) fail('PR_CREATE_UNCERTAIN');
      if (d.kind === 'proposal' && !revalidate(workspace, s.base, d.proposal)) fail('PROPOSAL_STALE');
      const bytes = d.kind === 'history' ? Buffer.concat([contents(s, d.path), ...d.rows.map(rowBytes)]) : Buffer.from(d.proposal.bytes);
      if (sha256(bytes) !== d.contentDigest || build(s, d, bytes) !== d.candidate) fail('APPROVAL_STALE');
      const fresh = () => {
        s.identity();
        if (s.remoteRef(s.branch) !== d.base) fail('PROTECTED_BASE_MOVED');
      };
      if (!remote) {
        if (d.refIntent) fail('REF_CREATE_UNCERTAIN');
        fresh();
        update({ status: 'claimed', refIntent: true });
        effect = true;
        // An empty expectation tells send-pack this exact ref must not exist, even for a fast-forward.
        const receipt = s.g(['push', '--porcelain', `--force-with-lease=${ref}:`, dest.remote, `${d.candidate}:${ref}`]).toString();
        if (!receipt.split(/\r?\n/).some(line => line.startsWith(`*\t${d.candidate}:${ref}\t`))) {
          return update({ status: 'held', code: 'REF_CREATE_NOT_CONFIRMED', refRejected: true }, true);
        }
        remote = s.remoteRef(ref);
        if (remote !== d.candidate) fail('REF_CREATE_UNCERTAIN');
      } else if (!d.refIntent || d.refRejected) fail('UNOWNED_REMOTE_REF');
      update({ status: 'ref-observed' });
      fresh();
      if (s.remoteRef(ref) !== d.candidate || prs(s, d)) fail('PR_PRECONDITION_CHANGED');
      update({ status: 'ref-observed', prIntent: true });
      effect = true;
      const created = s.gh(['--method', 'POST', `${s.endpoint}/pulls`, '--input', '-'], JSON.stringify({
        title: title(d), body: body(d), base: dest.protectedBranch, head: `${dest.repository.split('/')[0]}:${d.branch}`, head_repo: dest.repository.split('/')[1],
      }));
      pr = prs(s, d);
      if (!pr || created?.number !== pr.number || pr.state !== 'open') fail('PR_CREATE_UNCERTAIN');
      fresh();
      if (s.remoteRef(ref) !== d.candidate) fail('REMOTE_HEAD_MOVED');
      return update({ status: 'opened', pr: pr.number }, true);
    });
  } catch (error) {
    const code = error instanceof HistoryError ? error.message : 'DELIVERY_UNAVAILABLE';
    return update({ status: effect || code.endsWith('_UNCERTAIN') ? 'uncertain' : 'held', code }, true);
  }
}
