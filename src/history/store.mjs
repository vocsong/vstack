import * as fs from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { git, withGitRun } from '../git.mjs';
import { sha256 } from '../policy.mjs';
import { excludeState, legacyState, modernState } from '../../skills/vcore/scripts/state.mjs';
import { fail, id, json, outcomes, project, publicLine, publicRows, rawEvent, rawLine, runId, same, shape } from './records.mjs';

const empty = Buffer.alloc(0);
const stat = path => fs.lstatSync(path, { throwIfNoEntry: false });
const real = path => fs.realpathSync.native(path);
const equalPath = (a, b) => !relative(a, b);
const text = (cwd, ...args) => git(cwd, ...args).toString().replace(/\r?\n$/, '');
const max = 32 * 1024 * 1024;
function directory(path) {
  const s = stat(path);
  if (s && (!s.isDirectory() || !equalPath(path, real(path)))) fail('UNSAFE_STATE');
  return Boolean(s);
}
function file(path) {
  const s = stat(path);
  if (s && (!s.isFile() || s.nlink !== 1 || !equalPath(path, real(path)) || s.size > max)) fail('UNSAFE_STATE');
  return s;
}
function read(path) { return file(path) ? fs.readFileSync(path) : empty; }
function inside(root, path) {
  const rel = relative(root, path);
  return rel && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel);
}
function layout(workspace) {
  const cwd = real(workspace);
  if (!equalPath(real(text(cwd, 'rev-parse', '--show-toplevel')), cwd)) fail('AMBIGUOUS_CHECKOUT');
  const common = resolve(text(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const main = dirname(common);
  if (basename(common) !== '.git' || !directory(common) ||
      text(main, 'rev-parse', '--is-bare-repository') !== 'false' ||
      !equalPath(real(text(main, 'rev-parse', '--show-toplevel')), main) ||
      !equalPath(real(text(main, 'rev-parse', '--absolute-git-dir')), common)) fail('AMBIGUOUS_CHECKOUT');
  const state = join(main, modernState);
  directory(state);
  for (const checkout of new Set([main, cwd])) {
    if (git(checkout, 'ls-files', '-z', '--', `:(top,icase)${modernState}`).length) fail('TRACKED_STATE');
  }
  return { cwd, common, main, state, raw: join(state, 'runs.jsonl'), journal: join(state, 'history-v1.json') };
}
function syncDir(dir) {
  if (process.platform !== 'win32') {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
}
function durableWrite(path, data, flags) {
  const fd = fs.openSync(path, flags, 0o600);
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function save(l, state) {
  const data = rawLine({ state, sha256: sha256(rawLine(state)) });
  if (data.length > max) fail('JOURNAL_LIMIT');
  const temp = join(l.state, `history-${randomUUID()}.tmp`);
  durableWrite(temp, data, 'wx');
  fs.renameSync(temp, l.journal);
  syncDir(l.state);
}
function load(l) {
  const raw = read(l.raw);
  if (!file(l.journal)) return { version: 1, events: [], batches: [], deliveries: [], append: null };
  const bytes = read(l.journal);
  const doc = json(bytes, 'UNPROVEN_JOURNAL');
  shape(doc, ['state', 'sha256'], [], 'UNPROVEN_JOURNAL');
  const { state } = doc;
  shape(state, ['version', 'events', 'batches', 'deliveries', 'append'], [], 'UNPROVEN_JOURNAL');
  if (!bytes.equals(rawLine(doc)) || doc.sha256 !== sha256(rawLine(state)) || state.version !== 1 ||
      !Array.isArray(state.events) || !Array.isArray(state.batches) || !Array.isArray(state.deliveries)) fail('UNPROVEN_JOURNAL');
  const rows = [];
  for (const entry of state.events) {
    shape(entry, ['input', 'result'], [], 'UNPROVEN_JOURNAL');
    if (entry.result.public) {
      const { version, run, outcome, ...projection } = entry.result.public;
      rows.push(publicLine(project(run, outcome, projection)));
    }
  }
  publicRows(Buffer.concat(rows));
  if (state.events.length && !state.append) fail('UNPROVEN_JOURNAL');
  if (state.append) {
    shape(state.append, ['offset', 'prefix'], [], 'UNPROVEN_JOURNAL');
    const { offset, prefix } = state.append;
    const tail = rawLine(state.events.at(-1).input.event);
    if (!Number.isSafeInteger(offset) || offset < 0 || raw.length < offset || sha256(raw.subarray(0, offset)) !== prefix ||
        !tail.subarray(0, raw.length - offset).equals(raw.subarray(offset))) fail('RAW_DIVERGED');
    if (raw.length !== offset + tail.length) {
      if (!l.writing) fail('RECOVERY_REQUIRED');
      durableWrite(l.raw, tail.subarray(raw.length - offset), 'a');
      syncDir(l.state);
    }
  }
  return state;
}

/** All mutations cooperate through one lock; an interrupted owner requires manual recovery. */
export function transact(workspace, action, { write = true } = {}) {
  return withGitRun(() => {
    const l = layout(workspace);
    const lock = join(l.common, 'vstack-history.lock');
    if (!write) {
      if (stat(lock)) fail('WRITER_LOCKED');
      const state = load(l);
      if (stat(lock)) fail('WRITER_LOCKED');
      return action(l, state);
    }
    try { fs.mkdirSync(lock, { mode: 0o700 }); } catch (error) {
      if (error.code === 'EEXIST') fail('WRITER_LOCKED');
      throw error;
    }
    try {
      l.writing = true;
      const info = join(l.common, 'info');
      directory(info);
      file(join(info, 'exclude'));
      excludeState(l.common, modernState);
      const names = ['runs.jsonl', 'history-v1.json', 'history-ignore-probe'].map(name => `${modernState}/${name}`);
      const ignored = git(l.main, 'check-ignore', '--', ...names).toString().trimEnd().split(/\r?\n/);
      if (!names.every(name => ignored.includes(name))) fail('STATE_NOT_IGNORED');
      if (!directory(l.state)) { fs.mkdirSync(l.state, { mode: 0o700 }); syncDir(l.main); }
      const state = load(l);
      return action(l, state, () => save(l, state));
    } finally { fs.rmdirSync(lock); }
  });
}
function readHistory(l, raw) {
  const latest = new Map();
  const legacyPath = join(l.main, legacyState, 'runs.jsonl');
  let legacy = empty;
  try {
    const canonical = real(legacyPath);
    if (!inside(l.main, canonical)) fail('UNSAFE_LEGACY');
    if (!equalPath(canonical, l.raw)) legacy = read(canonical);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const bytes of [legacy, raw]) {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const event = json(Buffer.from(line), 'INVALID_RAW_HISTORY');
      if (!runId(event?.run)) continue;
      const key = event.run.toLowerCase();
      if (event.outcome === 'started') {
        if (latest.has(key)) fail('AMBIGUOUS_RUN');
        latest.set(key, { start: event });
      } else if (outcomes.includes(event.outcome) && latest.has(key)) {
        latest.get(key).end = event;
      }
    }
  }
  return latest;
}
export function completions(state) { return state.events.filter(item => item.result.public); }
export function record(workspace, input) {
  if (input.phase === 'first') {
    shape(input, ['phase', 'event', 'projection'], ['observation']);
    if (input.observation !== undefined) {
      shape(input.observation, ['kind', 'rule', 'check', 'base', 'candidate', 'taskFile', 'taskSha256']);
      const { kind, rule, check, base, candidate, taskFile, taskSha256 } = input.observation;
      if (kind !== 'missing-required-check' || ![rule, check].every(v => typeof v === 'string' && id.test(v)) ||
        ![base, candidate].every(v => typeof v === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v)) ||
        typeof taskFile !== 'string' || !isAbsolute(taskFile) || typeof taskSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(taskSha256)) fail('INVALID_OBSERVATION');
    }
  } else if (input.phase === 'resolve') {
    shape(input, ['phase', 'event', 'expected']);
    rawEvent(input.expected, ['held']);
  } else shape(input, ['event']);
  rawEvent(input.event, input.phase === 'first' ? outcomes : input.phase === 'resolve' ? outcomes.filter(o => o !== 'held') : ['started']);
  return transact(workspace, (l, state, commit) => {
    const prior = state.events.find(entry => same(entry.input, input));
    if (prior) return prior.result;
    const raw = read(l.raw);
    if (raw.length && raw.at(-1) !== 10) fail('RAW_DIVERGED');
    const { event, expected, phase } = input;
    const old = readHistory(l, raw).get(event.run.toLowerCase());
    let count = completions(state).length;
    const result = { count };
    if (!phase) {
      if (old) fail('START_CONFLICT');
    } else {
      if (!old) fail('NO_START');
      if (event.run !== old.start.run) fail('RUN_CONFLICT');
      if (phase === 'first') {
        if (old.end) fail('FIRST_CONFLICT');
        result.public = project(randomUUID(), event.outcome, input.projection);
        for (const key of ['playbook', 'size', 'acceptance']) {
          if ((event[key] !== undefined && event[key] !== result.public[key]) ||
             (old.start[key] !== undefined && key !== 'acceptance' && old.start[key] !== result.public[key])) fail('PROJECTION_CONFLICT');
        }
        result.count = ++count;
        result.batch = Math.ceil(count / 10);
        if (count % 10 === 0) state.batches.push({ id: result.batch, status: 'due' });
      } else if (!old.end || !same(expected, old.end)) fail('STALE_RESOLUTION');
    }
    state.events.push({ input, result });
    state.append = { offset: raw.length, prefix: sha256(raw) };
    commit();
    durableWrite(l.raw, rawLine(event), 'a');
    syncDir(l.state);
    return result;
  });
}
