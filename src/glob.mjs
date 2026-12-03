const unsafe = /[\\\x00-\x1f\x7f-\x9f]/u;
const segmentsOK = text => text.split('/').every(p => p && p !== '.' && p !== '..');

// Expand comma alternatives, including nested braces. Non-alternating braces are literal.
// Bound expansion for policy files containing combinatorial patterns.
function expand(glob) {
  const pending = [glob], result = [];
  while (pending.length) {
    const text = pending.pop();
    const stack = [];
    let expanded = false;
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '{') stack.push([i]);
      else if (text[i] === ',' && stack.length) stack.at(-1).push(i);
      else if (text[i] === '}' && stack.length) {
        const positions = stack.pop();
        if (positions.length < 2) continue;
        const start = positions[0];
        positions.push(i);
        for (let j = 0; j < positions.length - 1; j++) {
          pending.push(text.slice(0, start) + text.slice(positions[j] + 1, positions[j + 1]) + text.slice(i + 1));
        }
        if (pending.length + result.length > 4096) return null;
        expanded = true;
        break;
      }
    }
    if (!expanded) result.push(text);
  }
  return result;
}

const cache = new Map();
function compile(glob) {
  if (typeof glob !== 'string' || unsafe.test(glob) || !segmentsOK(glob)) return null;
  if (cache.has(glob)) return cache.get(glob);
  const variants = expand(glob);
  const patterns = variants?.every(segmentsOK) ? variants.map(text => text.split('/')) : null;
  if (cache.size >= 256) cache.clear();
  cache.set(glob, patterns);
  return patterns;
}

/** Return whether a policy glob is a safe relative POSIX pattern. */
export function validateGlob(glob) { return compile(glob) !== null; }

// Match a segment in linear space. On mismatch, the last star can consume one more character.
function matchSegment(segment, pattern) {
  const text = Array.from(segment), tokens = Array.from(pattern);
  let i = 0, j = 0, star = -1, consumed = 0;
  while (i < text.length) {
    if (tokens[j] === '*') { star = j++; consumed = i; }
    else if (tokens[j] === '?' || tokens[j] === text[i]) { i++; j++; }
    else if (star !== -1) { i = ++consumed; j = star + 1; }
    else return false;
  }
  while (tokens[j] === '*') j++;
  return j === tokens.length;
}

/** Match repo-relative POSIX paths, including leading dots, without invoking a shell. */
export function matchGlob(path, glob) {
  if (typeof path !== 'string' || !segmentsOK(path)) return false;
  const parts = path.split('/');
  const hasDot = parts.some(part => part.startsWith('.'));
  return compile(glob)?.some(pattern => {
    let trailing = pattern.length;
    while (trailing && pattern[trailing - 1] === '**') trailing--;
    let reachable = new Set([0]);
    for (const [j, token] of pattern.entries()) {
      // The reference's non-dot matcher requires the slash before a trailing globstar.
      if (!hasDot && trailing > 0 && j === trailing) reachable.delete(parts.length);
      if (!reachable.size) return false;
      if (token === '**') {
        // Every position at or beyond the earliest reachable position can match.
        let first = parts.length;
        for (const i of reachable) first = Math.min(first, i);
        reachable = new Set(Array.from({ length: parts.length - first + 1 }, (_, i) => first + i));
      } else {
        reachable = new Set([...reachable].filter(i => i < parts.length && matchSegment(parts[i], token)).map(i => i + 1));
      }
    }
    return reachable.has(parts.length);
  }) ?? false;
}
