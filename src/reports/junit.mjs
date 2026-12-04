import { countInventory } from './counts.mjs';

export const maxReportBytes = 64 * 1024 * 1024;
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const xmlSpace = /^[\t\r\n ]*$/;
const isSuite = tag => tag === 'testsuite' || tag === 'testsuites';
const tally = () => ({ tests: 0, synthetic: 0, errors: 0, failures: 0, skipped: 0 });
const tallyKeys = Object.keys(tally());
const nodeStatuses = ['pass', 'fail', 'skipped', 'todo', 'cancelled'];
const nodeCounters = /^(tests|suites|pass|fail|skipped|todo|cancelled) (\d+)$/;
const nodeCancellations = new Set(['cancelledByParent', 'testAborted', 'parentAlreadyFinished', 'testTimeoutFailure']);

function reconcileNode(inventory, leaves, summary, suites, parents, isTestFile) {
  if (['tests', 'suites', ...nodeStatuses].some(key => !Number.isSafeInteger(summary[key]))) return null;
  const omitted = new Set();
  const candidates = { pass: [], skipped: [], todo: [] };
  for (const { result, classname, nodeStatus, bare, fileName } of leaves) {
    if (nodeStatus) result.status = nodeStatus;
    if (classname !== 'test') continue;
    if (result.status === 'pass' && bare) {
      if (fileName && isTestFile?.(fileName)) omitted.add(result);
      else candidates.pass.push(result);
    } else if (result.status === 'skipped' || result.status === 'todo') {
      candidates[result.status].push(result);
    }
  }
  summary.tests -= omitted.size;
  summary.pass -= omitted.size;
  const counts = countInventory(inventory.filter(result => !omitted.has(result)));
  let leafSuites = 0, parentTests = 0;
  const missing = new Map();
  for (const status of nodeStatuses) {
    if (summary[status] < 0) return null;
    const extra = counts[status] - summary[status];
    if (extra < 0) {
      missing.set(status, -extra);
      parentTests -= extra;
      continue;
    }
    if (extra > (candidates[status]?.length ?? 0)) return null;
    if (status === 'pass' && extra) {
      // Empty describes and ordinary passing tests have the same XML shape.
      if (extra !== candidates.pass.length) return null;
      for (const result of candidates.pass) omitted.add(result);
    }
    // Validate suppressed suites against Node's totals but retain them for policy checks.
    leafSuites += extra;
  }
  // Node uses <testsuite> for both describes and tests with subtests, and does
  // not serialize their own status (even when the body threw). The summary
  // must account for exactly one extra result per test with subtests.
  const k = suites + leafSuites - summary.suites;
  if (k < 0 || k > parents.length || counts.tests - leafSuites + k !== summary.tests || parentTests !== k) return null;
  const eligibleToPass = parents.filter(parent => !parent.failedChild);
  const passing = missing.get('pass') ?? 0;
  if (passing > eligibleToPass.length) return null;
  const result = inventory.filter(entry => !omitted.has(entry));
  // Name parents only when the summary and XML identify them, rather than
  // crediting an arbitrary describe as a test in a mixed report.
  const otherStatuses = missing.size - Number(passing > 0);
  const nonPassing = passing === eligibleToPass.length ? parents.filter(parent => parent.failedChild) : parents;
  for (const [status, count] of missing) {
    const pool = status === 'pass' ? eligibleToPass : nonPassing;
    const known = count === pool.length && (status === 'pass' || otherStatuses === 1);
    for (let i = 0; i < count; i++) {
      result.push({ name: known ? pool[i].name : '[test with subtests]', status });
    }
  }
  return result;
}

function decode(value) {
  return value.replace(/&(?:amp|lt|gt|quot|apos|#[0-9]+|#x[\da-fA-F]+);|&/g, ref => {
    if (ref === '&') throw new Error('Invalid entity');
    const token = ref.slice(1, -1);
    if (token[0] !== '#') return entities[token];
    const code = token[1] === 'x' ? Number.parseInt(token.slice(2), 16) : Number(token.slice(1));
    if (!(code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 0xd7ff) ||
          (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff))) {
      throw new Error('Invalid character reference');
    }
    return String.fromCodePoint(code);
  });
}

function declared(attrs, key) {
  if (!Object.hasOwn(attrs, key)) return undefined;
  const value = Number(attrs[key]);
  if (!/^\d+$/.test(attrs[key]) || !Number.isSafeInteger(value)) throw new Error('Invalid suite counter');
  return value;
}

/** Read the JUnit subset without resolving external entities or building an XML DOM. */
export function parse(text, { isTestFile } = {}) {
  if (Buffer.byteLength(text) > maxReportBytes) return null;
  const stack = [], leaves = [], parents = [], summary = Object.create(null);
  let inventory = [], suites = 0, duplicateCounter = false;
  const tag = /<(\/?)([\w:.-]+)([^<>]*?)>/y;
  // Quoted attribute values may themselves contain `>`.
  const open = /<([\w:.-]+)((?:[\t\r\n ]+[\w:.-]+[\t\r\n ]*=[\t\r\n ]*(?:"[^"<]*"|'[^'<]*'))*)[\t\r\n ]*(\/?)>/y;
  const attr = /[\t\r\n ]+([\w:.-]+)[\t\r\n ]*=[\t\r\n ]*(?:"([^"<]*)"|'([^'<]*)')/g;
  let rootSeen = false, i = text.startsWith('\uFEFF') ? 1 : 0;

  function close() {
    const entry = stack.pop(), parent = stack.at(-1);
    if (entry.tag === 'testcase') {
      const status = entry.errors || entry.failures ? 'fail' : entry.skipped ? 'skipped' : 'pass';
      const result = { name: entry.name, status };
      // Provenance is in-process only; keep the existing name/status inventory shape.
      if (entry.collection || (status === 'fail' && entry.attrs.classname === 'test' &&
          stack.length === 1 && isTestFile?.(entry.attrs.name))) Object.defineProperty(result, 'collection', { value: true });
      inventory.push(result);
      leaves.push({ result, classname: entry.attrs.classname, nodeStatus: entry.nodeStatus,
        bare: !entry.hasChildren, fileName: stack.length === 1 && parent.tag === 'testsuites' ? entry.attrs.name : undefined });
      entry.skipped = Number(status === 'skipped');
      entry.nodeFailed = status === 'fail' && entry.nodeStatus !== 'todo';
    } else if (isSuite(entry.tag)) {
      if (parent) suites++;
      const tests = declared(entry.attrs, 'tests');
      const failures = declared(entry.attrs, 'failures');
      const skipped = declared(entry.attrs, 'skipped');
      const errors = declared(entry.attrs, 'errors');
      // Some reporters (including Node) count each immediate child suite as one result.
      // Choose one convention for the entire tuple, never one per attribute.
      const extraErrors = counts => {
        const extra = (errors ?? counts.errors) - counts.errors;
        // Collection errors may or may not be included in the reported tests total.
        if (extra < 0 || (tests !== undefined && (tests < counts.tests || tests > counts.tests + counts.synthetic + extra)) ||
            (failures !== undefined && failures !== counts.failures) ||
            (skipped !== undefined && skipped !== counts.skipped)) return undefined;
        return extra;
      };
      const extra = extraErrors(entry) ?? extraErrors(entry.direct);
      if (extra === undefined || extra > 100_000 - entry.synthetic || inventory.length + extra > 1_000_000) {
        throw new Error('Inconsistent suite counters');
      }
      const name = `${entry.attrs.name || entry.tag} > [suite error]`;
      for (let n = 0; n < extra; n++) inventory.push(Object.defineProperty({ name, status: 'fail' }, 'collection', { value: true }));
      entry.synthetic += extra;
      entry.errors += extra;
      entry.nodeFailed ||= extra > 0;
      if (parent && entry.tag === 'testsuite') {
        parents.push({ name: `test > ${entry.attrs.name || '[test with subtests]'}`, failedChild: entry.nodeFailed });
      }
    }
    if (parent && (entry.tag === 'testcase' || isSuite(entry.tag))) {
      parent.nodeFailed ||= entry.nodeFailed;
      for (const key of tallyKeys) parent[key] += entry[key];
      parent.direct.tests++;
      for (const key of ['errors', 'failures', 'skipped']) parent.direct[key] += Number(entry[key] > 0);
    }
  }

  try {
    while (i < text.length) {
      const start = text.indexOf('<', i);
      if (!stack.length && !xmlSpace.test(text.slice(i, start < 0 ? undefined : start))) return null;
      if (start < 0) break;
      i = start;
      const special = [['<!--', '-->'], ['<![CDATA[', ']]>'], ['<?', '?>']].find(([prefix]) => text.startsWith(prefix, i));
      if (special) {
        const [prefix, end] = special;
        const stop = text.indexOf(end, i + prefix.length);
        if (stop < 0 || prefix === '<![CDATA[' && !stack.length) return null;
        if (prefix === '<!--' && stack.length === 1 && stack[0].tag === 'testsuites') {
          const counter = nodeCounters.exec(text.slice(i + prefix.length, stop).trim());
          if (counter) {
            const [, key, value] = counter;
            duplicateCounter ||= Object.hasOwn(summary, key);
            summary[key] = Number(value);
          }
        }
        i = stop + end.length;
        continue;
      }
      if (text.startsWith('</', i)) {
        tag.lastIndex = i;
        const end = tag.exec(text);
        if (!end || !xmlSpace.test(end[3]) || stack.at(-1)?.tag !== end[2]) return null;
        i = tag.lastIndex;
        close();
        continue;
      }
      // In particular, DOCTYPE and ENTITY declarations have no valid token here.
      open.lastIndex = i;
      const startTag = open.exec(text);
      if (!startTag) return null;
      i = open.lastIndex;
      const [, name, attributes, selfClosed] = startTag;
      const parent = stack.at(-1), attrs = Object.create(null);
      for (const [, key, double, single] of attributes.matchAll(attr)) {
        if (Object.hasOwn(attrs, key)) return null;
        attrs[key] = decode(double ?? single);
      }
      if (!parent) {
        if (rootSeen || !isSuite(name)) return null;
        rootSeen = true;
      } else if (isSuite(name) || name === 'testcase') {
        if (!isSuite(parent.tag)) return null;
      }
      const entry = { tag: name, attrs, ...tally(), direct: isSuite(name) ? tally() : undefined };
      if (name === 'testcase') {
        if (!attrs.name?.trim()) return null;
        entry.tests = 1;
        entry.name = attrs.classname ? `${attrs.classname} > ${attrs.name}` : attrs.name;
      }
      if (parent?.tag === 'testcase' || isSuite(parent?.tag)) {
        if (name === 'error' || name === 'failure') {
          const key = name === 'error' ? 'errors' : 'failures';
          if (parent.tag === 'testcase') {
            parent[key] = 1;
            parent.collection ||= attrs.type === 'hookFailed' || attrs.type === 'uncaughtException' ||
              attrs.type === 'unhandledRejection' || name === 'error' ||
              (isSuite(stack.at(-2)?.tag) && stack.at(-2).attrs.name === parent.attrs.name &&
               parent.attrs.classname === parent.attrs.name);
            if (name === 'failure' && nodeCancellations.has(attrs.type)) parent.nodeStatus ??= 'cancelled';
          } else {
            parent[key]++;
            parent.nodeFailed = true;
            parent.synthetic++;
            parent.direct[key]++;
            parent.direct.synthetic++;
            inventory.push(Object.defineProperty({ name: `${parent.attrs.name || parent.tag} > [suite ${name}]`,
              status: 'fail' }, 'collection', { value: true }));
          }
        } else if (name === 'skipped' && parent.tag === 'testcase') {
          parent.skipped = 1;
          if (attrs.type === 'todo') parent.nodeStatus = 'todo';
        }
      }
      if (parent) parent.hasChildren = true;
      stack.push(entry);
      if (selfClosed) close();
    }
    if (!rootSeen || stack.length) return null;
    if (Object.hasOwn(summary, 'suites') || ['tests', 'pass', 'fail'].every(key => Object.hasOwn(summary, key))) {
      if (duplicateCounter) return null;
      inventory = reconcileNode(inventory, leaves, summary, suites, parents, isTestFile);
    }
    return inventory ? { counts: countInventory(inventory), inventory } : null;
  } catch {
    return null;
  }
}
