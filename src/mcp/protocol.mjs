import { assertCommit } from '../git.mjs';

export const protocolVersion = '2025-11-25';
const descriptions = {
  plan: 'Plan checks for the exact candidate without running them.',
  verify: 'Run full verification and record advisory local evidence.',
  gate: 'Evaluate the engine gate without running checks or using unsigned local evidence.',
  status: 'Recompute freshness of advisory local evidence.',
  report: 'Read a bounded summary of advisory local evidence and its freshness.',
};
const tools = new Map(Object.entries(descriptions).map(([name, description]) => [name, {
  name, description, inputSchema: { type: 'object', additionalProperties: false,
    properties: { candidate: { type: 'string', pattern: '^[0-9a-f]{40}(?:[0-9a-f]{24})?$' } },
    ...(name === 'verify' ? { required: ['candidate'] } : {}) },
}]));
export function toolList() { return { tools: [...tools.values()] }; }

const frameLimit = 16 * 1024;
const responseLimit = 64 * 1024;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const only = (v, keys) => object(v) && Object.keys(v).every(k => keys.includes(k));
// MCP parameter metadata is an optional object, never a source of dispatch or trust inputs.
const metaOK = p => !Object.hasOwn(p, '_meta') || object(p._meta);
const idOK = id => Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 128);
const infoOK = v => object(v) && typeof v.name === 'string' && typeof v.version === 'string';

/** @param {import('node:stream').Readable} input @param {import('node:stream').Writable} output */
export function serve(input, output, controller, { version, signal } = {}) {
  let phase = 'new', active, stopped = false, used = 0, overflow = false;
  const buffer = Buffer.alloc(frameLimit);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  return new Promise(resolve => {
    const stop = () => {
      if (!stopped) {
        stopped = true;
        input.off('data', consume);
        input.destroy();
        active?.abort.abort();
      }
      if (!active) resolve();
    };
    function send(payload) {
      if (stopped) return;
      const encode = value => JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n';
      let bytes = encode(payload);
      if (Buffer.byteLength(bytes) > responseLimit) {
        bytes = encode({ id: payload.id, error: { code: -32603, message: 'Response exceeds limit' } });
      }
      if (output.writableLength + Buffer.byteLength(bytes) > 2 * responseLimit) {
        // Drop queued backpressured writes so POSIX stdio does not keep the process alive after stop.
        output.destroy();
        return stop();
      }
      output.write(bytes);
    }
    const error = (id, code, message) => send({ id, error: { code, message } });
    const result = (id, value) => send({ id, result: value });
    function dispatch(m) {
      const id = idOK(m?.id) ? m.id : null;
      if (!only(m, ['jsonrpc', 'method', 'id', 'params']) || m.jsonrpc !== '2.0' || typeof m.method !== 'string' ||
          (Object.hasOwn(m, 'id') && id === null)) {
        if (object(m) && m.jsonrpc === '2.0' && !Object.hasOwn(m, 'method') && id !== null &&
            (Object.hasOwn(m, 'result') || Object.hasOwn(m, 'error'))) return; // No server requests.
        return error(id, -32600, 'Invalid request');
      }
      const p = m.params;
      if (id === null) {
        if (m.method === 'notifications/initialized' && phase === 'initializing' &&
            (p === undefined || (object(p) && metaOK(p)))) phase = 'ready';
        if (m.method === 'notifications/cancelled' && active && only(p, ['requestId', 'reason', '_meta']) && metaOK(p) &&
            (p.reason === undefined || typeof p.reason === 'string') && p.requestId === active.id) active.abort.abort();
        return;
      }
      if (active?.id === id) return stop(); // Ambiguous request ID cannot be answered safely.
      if (m.method === 'initialize') {
        if (phase !== 'new' || !object(p) || !metaOK(p) || !infoOK(p.clientInfo) || !object(p.capabilities) ||
            typeof p.protocolVersion !== 'string' || !p.protocolVersion.length) return error(id, -32602, 'Invalid initialization');
        phase = 'initializing';
        return result(id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'vstack', version } });
      }
      if (m.method === 'ping') return p === undefined || (object(p) && metaOK(p)) ? result(id, {}) : error(id, -32602, 'Invalid ping');
      if (phase !== 'ready') return error(id, -32002, 'Server not initialized');
      if (m.method === 'tools/list') {
        if (p !== undefined && (!only(p, ['_meta']) || !metaOK(p))) return error(id, -32602, 'Invalid list parameters');
        return result(id, toolList());
      }
      if (m.method !== 'tools/call') return error(id, -32601, 'Method not found');
      if (!only(p, ['name', 'arguments', '_meta']) || !metaOK(p) || !tools.has(p.name)) {
        return error(id, -32602, 'Invalid tool call');
      }
      const args = p.arguments === undefined ? {} : p.arguments;
      if (!only(args, ['candidate']) || (p.name === 'verify' && !Object.hasOwn(args, 'candidate')) ||
          (Object.hasOwn(args, 'candidate') && !validCandidate(args.candidate))) return error(id, -32602, 'Invalid tool arguments');
      if (active) return error(id, -32000, 'Tool busy');
      const abort = new AbortController();
      active = { id, abort };
      Promise.resolve().then(async () => {
        // Even a pre-dispatch abort must let verify mark its same-context evidence pending.
        if (p.name !== 'verify') abort.signal.throwIfAborted();
        const { value, ok } = await controller.call(p.name, args.candidate, { signal: abort.signal });
        if (!abort.signal.aborted) result(id, { content: [{ type: 'text', text: JSON.stringify(value) }],
          structuredContent: value, isError: ok !== true });
      }).catch(() => {
        if (!abort.signal.aborted) error(id, -32603, 'Controller failed');
      }).finally(() => {
        active = undefined;
        if (stopped) stop();
      });
    }
    function consume(chunk) {
      for (let start = 0; start < chunk.length && !stopped;) {
        const end = chunk.indexOf(10, start);
        const partEnd = end === -1 ? chunk.length : end;
        const length = partEnd - start;
        if (!overflow && used + length <= buffer.length) {
          chunk.copy(buffer, used, start, partEnd);
          used += length;
        } else overflow = true;
        if (end === -1) break;
        if (overflow) error(null, -32700, 'Frame exceeds limit');
        else {
          let message, parsed = false;
          try { message = JSON.parse(decoder.decode(buffer.subarray(0, used))); parsed = true; }
          catch { error(null, -32700, 'Parse error'); }
          if (parsed) dispatch(message);
        }
        used = 0;
        overflow = false;
        start = end + 1;
      }
    }
    input.on('data', consume);
    input.on('end', stop);
    input.on('close', stop);
    input.on('error', stop);
    output.on('error', stop);
    output.on('close', stop);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
  });
}

function validCandidate(value) {
  try { assertCommit(value); return true; }
  catch { return false; }
}
