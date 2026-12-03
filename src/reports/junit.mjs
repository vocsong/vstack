import { countInventory } from './counts.mjs';

export const maxReportBytes = 64 * 1024 * 1024;
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const xmlSpace = /^[\t\r\n ]*$/;
const isSuite = tag => tag === 'testsuite' || tag === 'testsuites';
const tally = () => ({ tests: 0, synthetic: 0, errors: 0, failures: 0, skipped: 0 });
const tallyKeys = Object.keys(tally());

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
  const stack = [], inventory = [];
  const nodeReport = isTestFile && /^\t<!-- suites \d+ -->\r?$/m.test(text);
  const tag = /<(\/?)([\w:.-]+)([^<>]*?)>/y;
  // Quoted attribute values may themselves contain `>`.
  const open = /<([\w:.-]+)((?:[\t\r\n ]+[\w:.-]+[\t\r\n ]*=[\t\r\n ]*(?:"[^"<]*"|'[^'<]*'))*)[\t\r\n ]*(\/?)>/y;
  const attr = /[\t\r\n ]+([\w:.-]+)[\t\r\n ]*=[\t\r\n ]*(?:"([^"<]*)"|'([^'<]*)')/g;
  let rootSeen = false, i = text.startsWith('\uFEFF') ? 1 : 0;

  function close() {
    const entry = stack.pop(), parent = stack.at(-1);
    if (entry.tag === 'testcase') {
      const status = entry.errors || entry.failures ? 'fail' : entry.skipped ? 'skipped' : 'pass';
      if (!(nodeReport && stack.length === 1 && parent.tag === 'testsuites' && status === 'pass' &&
            entry.attrs.classname === 'test' && !entry.hasChildren && isTestFile(entry.attrs.name))) {
        inventory.push({ name: entry.name, status });
      }
      entry.skipped = Number(status === 'skipped');
    } else if (isSuite(entry.tag)) {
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
      for (let n = 0; n < extra; n++) inventory.push({ name, status: 'fail' });
      entry.synthetic += extra;
      entry.errors += extra;
    }
    if (parent && (entry.tag === 'testcase' || isSuite(entry.tag))) {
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
          if (parent.tag === 'testcase') parent[key] = 1;
          else {
            parent[key]++;
            parent.synthetic++;
            parent.direct[key]++;
            parent.direct.synthetic++;
            inventory.push({ name: `${parent.attrs.name || parent.tag} > [suite ${name}]`, status: 'fail' });
          }
        } else if (name === 'skipped' && parent.tag === 'testcase') parent.skipped = 1;
      }
      if (parent) parent.hasChildren = true;
      stack.push(entry);
      if (selfClosed) close();
    }
    return rootSeen && !stack.length ? { counts: countInventory(inventory), inventory } : null;
  } catch {
    return null;
  }
}
