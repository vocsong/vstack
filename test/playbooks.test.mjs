import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

// Host-specific; stays in Vocs Code:
// - Flows page and latest history row: host docs and SKILL_PACK_VERSION.
// - Shared glossary alignment (host half only): host standards link and glossary file.
// - Fixed final report: host AGENTS.md fields and merge.md link.
// - Merge policy/base (host half only): host overlay and develop branch.
// - Report-only readiness: host merge.md and its readiness helper.
// - Trusted base planner: host feature-map.md and its planner command.

const root = fileURLToPath(new URL('../', import.meta.url));
const skillsDir = path.join(root, 'skills');
const overlayDir = path.join(root, '.vocs', 'playbooks');

const PLAYBOOKS = ['vbugfix', 'vfeature', 'vredesign', 'vrefactor'];
const FULL_CORE_READERS = [...PLAYBOOKS, 'varchitect'];
const BLOCKS = ['varchitect', 'vcore', 'vformal', 'vgrill', 'vmerge', 'vretro', 'vreview', 'vsetup', 'vslice', 'vspec', 'vverify'];
/** Only the user (or another v* skill, by path) starts these; the rest may auto-trigger. */
const USER_INVOKED = ['varchitect', 'vcore', 'vformal', 'vmerge', 'vretro', 'vsetup', 'vslice', 'vspec'];

const vSkills = readdirSync(skillsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && /^v[a-z]+$/.test(entry.name) && entry.name !== 'vstack')
  .map((entry) => entry.name)
  .sort();

function markdownFiles(dir        )           {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return markdownFiles(full);
    return entry.name.endsWith('.md') ? [full] : [];
  });
}

/** Relative targets from Markdown links and from backticked `../name/FILE.md` references. */
function relativeTargets(text        )           {
  const links = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  const ticks = [...text.matchAll(/`(\.\.\/[a-z]+\/[A-Za-z0-9.-]+\.md)`/g)].map((m) => m[1]);
  return [...links, ...ticks]
    .filter((target) => !/^[a-z]+:/i.test(target) && !target.startsWith('#'))
    .map((target) => target.split('#')[0])
    .filter(Boolean);
}

const hostTimeout = { timeout: 180_000 };

describe('bundled v* playbook skills', hostTimeout, () => {
  test('ships exactly the agreed inventory', () => {
    assert.deepEqual(vSkills, [...PLAYBOOKS, ...BLOCKS].sort());
    assert.ok(existsSync(path.join(skillsDir, 'housekeep', 'SKILL.md')));
  });

  testEach(vSkills, '%s has frontmatter every harness can load', (name) => {
    const text = readFileSync(path.join(skillsDir, name, 'SKILL.md'), 'utf8');
    const meta = parseFrontmatter(text);
    assert.equal(meta.name, name);
    const description = meta.description ?? '';
    assert.ok(description.length > 40);
    // Codex caps skill descriptions at 500 characters; Claude and Pi allow more.
    assert.ok(description.length <= 500);
    // A plain YAML scalar breaks on ": " or " #"; keep descriptions parseable by strict loaders (Pi).
    const raw = text.match(/^description: (.*)$/m)?.[1] ?? '';
    assert.equal(raw, description);
    assert.doesNotMatch(raw, /: | #/);
  });

  testEach(vSkills, '%s declares how it may be invoked, the same way on Claude, Pi and Codex', (name) => {
    const text = readFileSync(path.join(skillsDir, name, 'SKILL.md'), 'utf8');
    const userOnly = /^disable-model-invocation: true\r?$/m.test(text);
    assert.equal(userOnly, USER_INVOKED.includes(name));
    const codex = path.join(skillsDir, name, 'agents', 'openai.yaml');
    if (userOnly) assert.match(readFileSync(codex, 'utf8'), /^policy:\r?\n {2}allow_implicit_invocation: false\r?$/m);
    else assert.equal(existsSync(codex), false);
    // A description should open with what triggers it, not with the product name.
    assert.doesNotMatch(parseFrontmatter(text).description, /^Vocs Code/);
  });

  testEach(FULL_CORE_READERS, '%s starts from the shared vcore rules', (name) => {
    const text = readFileSync(path.join(skillsDir, name, 'SKILL.md'), 'utf8');
    assert.ok((text).includes('Read `../vcore/SKILL.md` first'));
  });

  testEach(vSkills.filter((name) => name !== 'vcore' && !FULL_CORE_READERS.includes(name)), '%s loads the shared vocabulary when invoked standalone',
    (name) => {
      const text = readFileSync(path.join(skillsDir, name, 'SKILL.md'), 'utf8');
      assert.ok((text).includes('Read the **Shared vocabulary** section of `../vcore/SKILL.md` before starting'));
    },
  );

  test('binds reviewer models to their own authenticated, read-only harnesses', () => {
    const text = readFileSync(path.join(skillsDir, 'vreview', 'SKILL.md'), 'utf8');
    const commands = text.split('```bash')[1]?.split('```')[0] ?? '';
    assert.ok((commands).includes('claude -p --model claude-opus-5-5 --effort high --permission-mode plan --tools Read,Grep,Glob'));
    assert.ok((commands).includes('pi -p --provider openai-codex --model gpt-6.2-sol --thinking high --no-session --no-extensions --tools read,grep,find,ls'));
    assert.ok((text).includes('Do not pass a Claude model to a Pi subagent'));
    assert.ok((text).includes('`sameFamily: true`'));
    assert.ok((text).includes('Do not advance an incomplete review'));
  });

  test('routes single-slice vfeature paths to the lead and multi-slice large runs through builder dispatch', () => {
    const text = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8');
    const small = text.split(/^## .*Small path/m)[1]?.split(/^## /m)[0];
    const large = text.split(/^## .*Large path/m)[1]?.split(/^## /m)[0];
    assert.match(small, /single slice/i);
    assert.match(small, /no builder/i);
    assert.ok((large).includes('[Dispatch a builder](#dispatch-builders)'));
    assert.match(large, /two or more independent slices/i);
  });

  test('keeps integrated acceptance separate from slice merges', () => {
    const feature = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8');
    const done = feature.split('## Done means')[1]?.replace(/\s+/g, ' ');
    assert.match(done, /integrated acceptance.*recorded \*\*passing\*\* result.*rollout gate/);
    assert.match(done, /small.path.*Feature map.*"acceptance":"pending".*"gated".*reason/);
    assert.ok((feature).includes('"acceptance":"passed|failed|pending|gated"'));
  });

  test('shows a generic start or end run record with optional vfeature acceptance', () => {
    const text = readFileSync(path.join(skillsDir, 'vcore', 'SKILL.md'), 'utf8').split('## Run record')[1]?.split('## Report')[0];
    const sample = text?.split('```json')[1]?.split('```')[0];
    assert.ok((sample).includes('"playbook":"<name>"'));
    assert.ok((sample).includes('"outcome":"started|merged|held|done|escalated|abandoned"'));
    assert.ok(!(sample).includes('"acceptance"'));
    assert.ok((text).includes('Other playbooks and start lines omit `acceptance`'));
    assert.ok((text).includes('"acceptance":"passed|failed|pending|gated"'));
  });

  test('requires the remote head to match verification and review before merging', () => {
    const text = readFileSync(path.join(skillsDir, 'vmerge', 'SKILL.md'), 'utf8');
    const preconditions = text.split('## 1. Preconditions')[1]?.split('## 2.')[0]?.replace(/\s+/g, ' ');
    assert.ok((preconditions).includes('observed remote head must equal both the verified head and the reviewed head'));
    assert.ok((preconditions).includes('run it and record its result'));
    assert.match(preconditions, /only when the overlay makes it the merge path; otherwise re-read the remote head.*--match-head-commit/);
  });

  test('binds each material spec criterion to an observable check and an owner', () => {
    const text = readFileSync(path.join(skillsDir, 'vspec', 'SKILL.md'), 'utf8');
    const shape = text.split('## Shape')[1]?.split('```')[1]?.replace(/\s+/g, ' ');
    assert.match(shape, /material acceptance criterion.*ID.*fixture or starting state.*observable expected outcome.*owner/);
  });

  test('keeps repository-specific verification commands out of bundled skills', () => {
    for (const name of vSkills) {
      for (const file of markdownFiles(path.join(skillsDir, name))) {
        assert.doesNotMatch(readFileSync(file, 'utf8'), /scripts\/(?:check-plan|pr-readiness|regression-replay)/, path.relative(root, file));
      }
    }
  });

  test('spells out vfeature builder precedence, the preflight hold and dispatch notice', () => {
    const text = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
    assert.ok((text).includes('`Builder: <harness> · <model> · <thinking>`'));
    assert.ok((text).includes('the later overlay layer wins'));
    assert.ok((text).includes('hold before creating any worktree or starting any builder'));
    assert.ok((text).includes('On Pi, call `builder_watch` with the state folder and run id after dispatch'));
    assert.ok((text).includes('copy `vfeature/pi/builder-wake.ts` into `~/.pi/agent/extensions/` once'));
    assert.ok((text).includes('On Claude, rely on native background notifications or scheduled wakeups'));
    assert.ok((text).includes("This harness can't wake me. Builders keep running; ask me for status and I'll check."));
  });

  test('marks an unavailable builder as a gate in vfeature dispatch', () => {
    const text = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8');
    const dispatch = text.split(/^## Dispatch builders\r?$/m)[1]?.split(/^## /m)[0];
    assert.ok((dispatch).includes('**Gate: builder unavailable.**'));
  });

  test('routes routine vfeature fixes to the lead and large reworks through resumed builders', () => {
    const text = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8');
    const dispatch = text.split(/^## Dispatch builders\r?$/m)[1]?.split(/^## /m)[0];
    const rule = dispatch?.match(/^\d+\. \*\*Re-dispatch\.\*\*[^\r\n]*(?:\r?\n {3}[^\r\n]*)*/m)?.[0].replace(/\s+/g, ' ') ?? '';
    assert.ok((rule).includes('NOT VERIFIED'));
    assert.ok((rule).includes('rebases, conflict resolution, and routine review or verify fixes'));
    assert.ok((rule).includes('builders.mjs resume-id'));
    assert.ok((rule).includes('the original brief path'));
    assert.ok((rule).includes('the exact findings and failing commands'));
    assert.ok((rule).includes('Resume a harness subagent instead if it supports resuming'));
    assert.ok((text).includes('unreported'));
  });

  test('tells the lead how to answer status requests and stop a prior attempt', () => {
    const text = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
    assert.ok((text).includes("When the owner asks for status, run `status` and show every builder's state, elapsed time against estimate, branch and log"));
    assert.ok((text.split('**Re-dispatch.**')[1]?.split('**Cleanup.**')[0]).includes('builders.mjs stop --id <id>'));
  });

  test('wires the bundled builder lifecycle into dispatch, monitoring, and cleanup', () => {
    const feature = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
    const merge = readFileSync(path.join(skillsDir, 'vmerge', 'SKILL.md'), 'utf8').split('## 6. After merge')[1];
    assert.equal(existsSync(path.join(skillsDir, 'vcore', 'scripts', 'builders.mjs')), true);
    for (const action of ['start', 'status', 'watch', 'resume-id', 'cleanup', 'sweep']) {
      assert.ok((feature).includes(`node <skills>/vcore/scripts/builders.mjs ${action}`));
    }
    assert.ok((feature).includes('At the start of every turn'));
    assert.ok((feature).includes('watch --state <state> --run <run>` in the background'));
    assert.ok((feature).includes('whatever the outcome'));
    assert.ok((feature).includes('VOCS_BUILDER_STATUS'));
    assert.ok((merge).includes('builders.mjs cleanup --state <state> --run <run> --slice <slice>'));
  });

  test('names the project glossary in the shared vocabulary section', () => {
    const core = readFileSync(path.join(skillsDir, 'vcore', 'SKILL.md'), 'utf8');
    const vocabulary = core.match(/^## Shared vocabulary\r?\n([\s\S]*?)(?=^## )/m)?.[1];
    const glossary = vocabulary?.match(/`(docs\/GLOSSARY\.md)`/)?.[1];
    assert.notEqual(glossary, undefined);
  });

  test('documents the engine helper and places source records outside skills', () => {
    for (const file of ['skills/vcore/SKILL.md', 'skills/vverify/SKILL.md', 'skills/vmerge/SKILL.md',
      'skills/vsetup/SKILL.md', 'docs/playbooks.md']) {
      assert.match(readFileSync(path.join(root, file), 'utf8'), /engine\.mjs/, file);
    }
    assert.match(readFileSync(path.join(skillsDir, 'vmerge/SKILL.md'), 'utf8'), /waitForHostedCi/);
    assert.equal(existsSync(path.join(skillsDir, 'SOURCE.md')), false);
    assert.equal(existsSync(path.join(root, 'docs/skills-source.md')), true);
    for (const file of markdownFiles(skillsDir)) {
      assert.doesNotMatch(readFileSync(file, 'utf8').replace(/\s+/g, ' '),
        /does not (?:change verification in this version|wire .*?engine)|engine (?:isn't|is not) wired/i, file);
    }
  });

  test('relative Markdown links in skills and playbook docs resolve', () => {
    const broken = [];
    for (const file of [...markdownFiles(skillsDir), path.join(root, 'docs/playbooks.md'), path.join(root, 'docs/skills-source.md')]) {
      for (const target of relativeTargets(readFileSync(file, 'utf8'))) {
        if (!existsSync(path.resolve(path.dirname(file), target))) broken.push(`${path.relative(root, file)} -> ${target}`);
      }
    }
    assert.deepEqual(broken, []);
  });

  test('carries the upstream MIT credits', () => {
    const credits = readFileSync(path.join(skillsDir, 'vcore', 'CREDITS.md'), 'utf8');
    for (const holder of ['Matt Pocock', 'Lauren Tan', 'Garry Tan']) {
      assert.ok((credits).includes(`Copyright (c) 2026 ${holder}`));
    }
    assert.ok((credits).includes('The above copyright notice and this permission notice shall be included'));
  });
});

describe('Repo overlays', hostTimeout, () => {
  test('fills the slots the playbooks read', () => {
    for (const file of ['feature-map.md', 'standards.md', 'merge.md']) {
      assert.equal(existsSync(path.join(overlayDir, file)), true, file);
    }
  });

  test('points at files that exist', () => {
    const broken           = [];
    for (const file of markdownFiles(overlayDir)) {
      for (const target of relativeTargets(readFileSync(file, 'utf8'))) {
        if (!existsSync(path.resolve(path.dirname(file), target))) broken.push(`${path.relative(root, file)} -> ${target}`);
      }
    }
    assert.deepEqual(broken, []);
  });

  test('declares a merge policy and the correct base for vstack', () => {
    const ours = readFileSync(path.join(overlayDir, 'merge.md'), 'utf8');
    assert.match(ours, /^## Policy: (auto|hold)\r?$/m);
    assert.ok(ours.includes('Base branch: `main`'));
  });
});

function testEach(rows, title, options, fn) {
  if (typeof options === 'function') [options, fn] = [hostTimeout, options];
  for (const row of rows) {
    const args = Array.isArray(row) ? row : [row];
    let i = 0;
    const name = title.replace(/%s|\$(\w+)/g, (_, key) => key ? row[key] : args[i++]);
    test(name, options, () => fn(...args));
  }
}

test('frontmatter parser rejects body delimiters and exposes quoted scalars', () => {
  assert.deepEqual(parseFrontmatter('# Body\n---\nname: example\n---\n'), {});
  const text = '---\r\nname: \'example\'\r\ndescription: "Quoted scalar"\r\n---\r\n';
  assert.deepEqual(parseFrontmatter(text), { name: 'example', description: 'Quoted scalar' });
  assert.notEqual(text.match(/^description: (.*)$/m)?.[1], parseFrontmatter(text).description);
});

// The pinned host uses plain frontmatter scalars; no host loader or YAML dependency is shipped.
function parseFrontmatter(text) {
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---(?:[ \t]*\r?\n|$)/.exec(text.replace(/^\uFEFF/, ''))?.[1] ?? '';
  return Object.fromEntries(Array.from(block.matchAll(/^([A-Za-z][\w-]*):[ \t]*(.*?)\r?$/gm),
    ([, key, value]) => [key, value.trim().replace(/^(['"])(.*)\1$/, '$2')]));
}

const layoutScript = fileURLToPath(new URL('../skills/vcore/scripts/overlay.mjs', import.meta.url));

test('OB-11 keeps a legacy repo overlay until a real modern overlay file appears', (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'playbook overlay ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const legacyRepo = path.join(repo, '.vocs', 'playbooks');
  const legacyHome = path.join(home, '.vocs', 'playbooks');
  const modernRepo = path.join(repo, '.vstack');
  const modernHome = path.join(home, '.vstack');
  const put = (dir, file, content) => {
    const target = path.join(dir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const layers = () => {
    const result = spawnSync(process.execPath, [layoutScript], {
      cwd: repo, env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  put(legacyHome, 'standards.md', 'personal standards');
  const files = { 'standards.md': '# Standards', 'feature-map.md': '# Feature map', 'merge.md': '## Policy: hold' };
  for (const [file, content] of Object.entries(files)) put(legacyRepo, file, content);
  assert.deepEqual(layers(), [legacyHome, legacyRepo]);
  const [personal, project] = layers();
  assert.equal(readFileSync(path.join(personal, 'standards.md'), 'utf8'), 'personal standards');
  for (const [file, content] of Object.entries(files)) {
    assert.equal(readFileSync(path.join(project, file), 'utf8'), content);
  }
  put(modernRepo, 'policy.json', '{}');
  put(modernRepo, 'notes/.gitkeep', '');
  assert.deepEqual(layers(), [legacyHome, legacyRepo]);
  put(modernHome, 'notes/vcore.md', 'modern personal');
  put(modernRepo, 'formal/nested/check.md', 'modern check');
  assert.deepEqual(layers(), [modernHome, modernRepo]);
});

function overlayFixture(t) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'overlay migration ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  mkdirSync(home);
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  const put = (base, file, text) => {
    const target = path.join(base, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  const lookup = (cwd = repo) => {
    const result = spawnSync(process.execPath, [layoutScript], {
      cwd, env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return { layers: JSON.parse(result.stdout), warning: result.stderr };
  };
  return { home, repo, put, lookup };
}

test('overlay lookup finds the Git root from a subfolder', (t) => {
  const { repo, put, lookup } = overlayFixture(t);
  const result = spawnSync('git', ['init', '-b', 'main'], { cwd: repo, encoding: 'utf8' });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  put(repo, '.vstack/standards.md', 'repo standards');
  put(repo, 'nested/.vstack/standards.md', 'not the repo overlay');
  assert.deepEqual(lookup(path.join(repo, 'nested')).layers, [path.join(repo, '.vstack')]);
});

test('overlay lookup keeps legacy personal rules when modern personal is empty', (t) => {
  const { home, put, lookup } = overlayFixture(t);
  put(home, '.vocs/playbooks/standards.md', 'personal standards');
  mkdirSync(path.join(home, '.vstack'));
  assert.deepEqual(lookup().layers, [path.join(home, '.vocs', 'playbooks')]);
  put(home, '.vstack/notes/vcore.md', 'modern personal');
  assert.deepEqual(lookup().layers, [path.join(home, '.vstack')]);
});

test('overlay lookup warns about competing repo roots and announces legacy merge holds', (t) => {
  const { repo, put, lookup } = overlayFixture(t);
  const modern = path.join(repo, '.vstack');
  const legacy = path.join(repo, '.vocs', 'playbooks');
  put(legacy, 'merge.md', '## Policy: hold');
  put(modern, 'standards.md', 'modern standards');
  const before = lookup();
  assert.deepEqual(before.layers, [modern]);
  assert.ok(before.warning.includes(modern));
  assert.ok(before.warning.includes(legacy));
  assert.ok(before.warning.includes(path.join(legacy, 'merge.md')));
  assert.match(before.warning, /hold if it cannot be evaluated/i);
  put(modern, 'merge.md', '## Policy: auto');
  const after = lookup();
  assert.deepEqual(after.layers, [modern]);
  assert.ok(after.warning.includes(modern));
  assert.ok(after.warning.includes(legacy));
  assert.doesNotMatch(after.warning, /hold if it cannot be evaluated/i);
});

test('overlay lookup announces legacy personal merge holds until a modern personal merge file exists', (t) => {
  const { home, put, lookup } = overlayFixture(t);
  put(home, '.vocs/playbooks/merge.md', '## Policy: hold');
  put(home, '.vstack/standards.md', 'modern personal standards');
  const before = lookup();
  assert.deepEqual(before.layers, [path.join(home, '.vstack')]);
  assert.match(before.warning, /Legacy merge holds still apply:.*hold if it cannot be evaluated/);
  assert.ok(before.warning.includes(path.join(home, '.vocs', 'playbooks', 'merge.md')));
  put(home, '.vstack/merge.md', '## Policy: auto');
  assert.doesNotMatch(lookup().warning, /Legacy merge holds still apply/);
});
