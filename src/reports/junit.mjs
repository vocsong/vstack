import { countInventory } from './counts.mjs';

export const maxReportBytes = 64 * 1024 * 1024;
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const xmlSpace = /^[\t\r\n ]*$/;
const isSuite = tag => tag === 'testsuite' || tag === 'testsuites';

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
export function parse(text) {
  if (Buffer.byteLength(text) > maxReportBytes) return null;
  const stack = [], inventory = [];
  const tag = /<(\/?)([\w:.-]+)([^<>]*?)>/y;
  // Quoted attribute values may themselves contain `>`.
  const open = /<([\w:.-]+)((?:[\t\r\n ]+[\w:.-]+[\t\r\n ]*=[\t\r\n ]*(?:"[^"<]*"|'[^'<]*'))*)[\t\r\n ]*(\/?)>/y;
  const attr = /[\t\r\n ]+([\w:.-]+)[\t\r\n ]*=[\t\r\n ]*(?:"([^"<]*)"|'([^'<]*)')/g;
  let rootSeen = false, i = text.startsWith('\uFEFF') ? 1 : 0;

  function close() {
    const entry = stack.pop(), parent = stack.at(-1);
    if (entry.tag === 'testcase') {
      const status = entry.errors || entry.failures ? 'fail' : entry.skipped ? 'skipped' : 'pass';
      inventory.push({ name: entry.name, status });
      entry.skipped = Number(status === 'skipped');
    } else if (isSuite(entry.tag)) {
      const errors = declared(entry.attrs, 'errors') ?? entry.errors;
      const extra = errors - entry.errors;
      // Missing collection errors may or may not be included in the reported tests total.
      const tests = declared(entry.attrs, 'tests') ?? entry.tests;
      if (extra < 0 || tests < entry.tests || tests > entry.tests + entry.synthetic + extra ||
          declared(entry.attrs, 'failures') !== undefined && Number(entry.attrs.failures) !== entry.failures ||
          declared(entry.attrs, 'skipped') !== undefined && Number(entry.attrs.skipped) !== entry.skipped ||
          extra > 100_000 - entry.synthetic || inventory.length + extra > 1_000_000) {
        throw new Error('Inconsistent suite counters');
      }
      const name = `${entry.attrs.name || entry.tag} > [suite error]`;
      for (let n = 0; n < extra; n++) inventory.push({ name, status: 'fail' });
      entry.synthetic += extra;
      entry.errors = errors;
    }
    if (parent && (entry.tag === 'testcase' || isSuite(entry.tag))) {
      for (const key of ['tests', 'synthetic', 'errors', 'failures', 'skipped']) parent[key] += entry[key];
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
      const entry = { tag: name, attrs, tests: 0, synthetic: 0, errors: 0, failures: 0, skipped: 0 };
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
            inventory.push({ name: `${parent.attrs.name || parent.tag} > [suite ${name}]`, status: 'fail' });
          }
        } else if (name === 'skipped' && parent.tag === 'testcase') parent.skipped = 1;
      }
      stack.push(entry);
      if (selfClosed) close();
    }
    return rootSeen && !stack.length ? { counts: countInventory(inventory), inventory } : null;
  } catch {
    return null;
  }
}
