import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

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

describe('bundled v* playbook skills', () => {
  test('ships exactly the agreed inventory', () => {
    assert.deepEqual(vSkills, [...PLAYBOOKS, ...BLOCKS].sort());
    assert.ok(existsSync(path.join(skillsDir, 'housekeep', 'SKILL.md')));
  });

  test('pins the playbook flows page and its latest history entry to the skill pack', () => {
    const page = 'docs/playbook-flows.html';
    const history = 'docs/PLAYBOOK-FLOWS.md';
    const fix = 'Keep the upstream flows metadata and latest history row in sync with the pinned pack.';
    const html = hostFixture[page];
    assert.ok(html, `${page} fixture is missing. ${fix}`);
    const version = html.match(/<meta name="vocs-skill-pack-version" content="([^"]+)"\s*\/?\s*>/)?.[1];
    const updated = html.match(/<meta name="vocs-flow-updated" content="([^"]+)"\s*\/?\s*>/)?.[1] ?? '';
    assert.equal(version, String(SKILL_PACK_VERSION), `Skill pack is v${SKILL_PACK_VERSION} but ${page} has version ${version ?? '(missing)'}. ${fix}`);
    const dateFix = `Set a valid YYYY-MM-DD date in ${page}'s vocs-flow-updated meta and the first History row in ${history}.`;
    assert.match(updated, /^\d{4}-\d{2}-\d{2}$/, dateFix);
    const date = new Date(`${updated}T00:00:00Z`);
    assert.equal(Number.isFinite(date.getTime()), true, dateFix);
    assert.equal(date.toISOString().slice(0, 10), updated, dateFix);

    const markdown = hostFixture[history];
    assert.ok(markdown, `${history} fixture is missing. ${fix}`);
    const section = markdown.split(/^## History\r?$/m)[1]?.split(/^## /m)[0];
    const firstRow = section?.trim().split(/\r?\n/)[2];
    const row = firstRow?.match(/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/);
    assert.deepEqual(row?.slice(1), [String(SKILL_PACK_VERSION), updated], `Add or update the first History row in ${history} to match v${version} and ${updated} in ${page}.`);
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

  test('routes the small and large vfeature paths through builder dispatch', () => {
    const text = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8');
    for (const size of ['Small', 'Large']) {
      const section = text.split(new RegExp(`^## .*${size} path`, 'm'))[1]?.split(/^## /m)[0];
      assert.ok((section).includes('[Dispatch a builder](#dispatch-builders)'));
    }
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

  test('routes vfeature follow-ups to a builder in the existing worktree', () => {
    const text = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8');
    const dispatch = text.split(/^## Dispatch builders\r?$/m)[1]?.split(/^## /m)[0];
    const rule = dispatch?.match(/^\d+\. \*\*Re-dispatch\.\*\*[^\r\n]*(?:\r?\n {3}[^\r\n]*)*/m)?.[0].replace(/\s+/g, ' ') ?? '';
    assert.ok((rule).includes('NOT VERIFIED'));
    assert.ok((rule).includes('a blocking review finding or a builder question'));
    assert.ok((rule).includes('a fresh run with the same configured builder on the same branch and worktree'));
    assert.ok((rule).includes('the original brief path'));
    assert.ok((rule).includes('the exact findings and failing commands'));
    assert.ok((rule).includes('Resume a harness subagent instead if it supports resuming'));
    assert.ok((rule).includes('The lead still does not edit the feature code'));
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
    for (const action of ['start', 'status', 'watch', 'cleanup', 'sweep']) {
      assert.ok((feature).includes(`node <skills>/vcore/scripts/builders.mjs ${action}`));
    }
    assert.ok((feature).includes('At the start of every turn'));
    assert.ok((feature).includes('watch --state <state> --run <run>` in the background'));
    assert.ok((feature).includes('whatever the outcome'));
    assert.ok((feature).includes('VOCS_BUILDER_STATUS'));
    assert.ok((merge).includes('builders.mjs cleanup --state <state> --run <run> --slice <slice>'));
  });

  test('points all phases at the same glossary as the legacy repo standards', () => {
    const core = readFileSync(path.join(skillsDir, 'vcore', 'SKILL.md'), 'utf8');
    const vocabulary = core.match(/^## Shared vocabulary\r?\n([\s\S]*?)(?=^## )/m)?.[1];
    const glossary = vocabulary?.match(/`(docs\/GLOSSARY\.md)`/)?.[1];
    assert.notEqual(glossary, undefined);
    const targets = relativeTargets(hostFixture['standards.md']).map(target => path.resolve(overlayDir, target));
    assert.ok(targets.includes(path.join(root, glossary)));
    assert.match(hostFixture[glossary], /^# .*glossary/im);
  });

  test('every relative reference between skills resolves', () => {
    const broken           = [];
    for (const name of vSkills) {
      for (const file of markdownFiles(path.join(skillsDir, name))) {
        for (const target of relativeTargets(readFileSync(file, 'utf8'))) {
          const resolved = path.resolve(path.dirname(file), target);
          if (!resolved.startsWith(skillsDir + path.sep) || !existsSync(resolved)) {
            broken.push(`${path.relative(root, file)} -> ${target}`);
          }
        }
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

describe('Repo overlays', () => {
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

  test('uses the repo’s fixed final report instead of defining another one', () => {
    const agents = hostFixture['AGENTS.md'].replace(/\r\n/g, '\n');
    const report = /^## Report tight\n([\s\S]*?)(?=^## )/m.exec(agents)?.[1] ?? '';
    const fields = [...report.matchAll(/^- \*\*([^*]+)\*\* —/gm)].map((match) => match[1]);
    assert.deepEqual(fields, ['Task', 'Done', 'Files', 'Verification', 'PR', 'Notes']);
    assert.ok((hostFixture['merge.md']).includes('../../AGENTS.md#report-tight'));
  });

  test('declares a merge policy and the correct base for each repo', () => {
    const merge = hostFixture['merge.md'];
    assert.match(merge, /^## Policy: (auto|hold)$/m);
    assert.ok(merge.includes('**Base branch:** `develop`'));
    const ours = readFileSync(path.join(overlayDir, 'merge.md'), 'utf8');
    assert.match(ours, /^## Policy: (auto|hold)\r?$/m);
    assert.ok(ours.includes('Base branch: `main`'));
  });

  test('reports readiness without making the helper the only merge path', () => {
    const merge = hostFixture['merge.md'].replace(/\s+/g, ' ');
    assert.match(merge, /report-only pilot.*pr-readiness\.mjs check.*Verification/);
    assert.match(merge, /NOT READY.*resolve or explain.*not an automatic block/);
    assert.ok((merge).includes('--match-head-commit <sha> --subject "<conventional title>"'));
    assert.match(merge, /pr-readiness\.mjs merge.*is not required/);
  });

  test('shows how to run the trusted base planner', () => {
    const map = hostFixture['feature-map.md'];
    assert.ok((map).includes('git show <base>:scripts/check-plan.mjs > <tmp>/check-plan.mjs'));
    assert.ok((map).includes('node <tmp>/check-plan.mjs --repo . --base <sha> --candidate <sha>'));
  });
});

function testEach(rows, title, fn) {
  for (const row of rows) {
    const args = Array.isArray(row) ? row : [row];
    let i = 0;
    const name = title.replace(/%s|\$(\w+)/g, (_, key) => key ? row[key] : args[i++]);
    test(name, () => fn(...args));
  }
}

// The pinned host uses plain frontmatter scalars; no host loader or YAML dependency is shipped.
function parseFrontmatter(text) {
  const block = /^---\r?\n([\s\S]*?)^---\r?$/m.exec(text)?.[1] ?? '';
  return Object.fromEntries(Array.from(block.matchAll(/^(\w+):[ \t]*(.*?)\r?$/gm),
    ([, key, value]) => [key, value.trim()]));
}

// Excerpts of host artifacts at a51e57f, for assertions that don't apply to vstack's own overlay.
const SKILL_PACK_VERSION = 14;
const hostFixture = {
  "docs/playbook-flows.html": "<meta name=\"vocs-skill-pack-version\" content=\"14\">\n" +
    "<meta name=\"vocs-flow-updated\" content=\"2026-12-03\">",
  "docs/PLAYBOOK-FLOWS.md": "## History\n" +
    "\n" +
    "| Version | Updated | Flow changes |\n" +
    "| --- | --- | --- |\n" +
    "| 14 | 2026-12-03 | Only the lead writes `runs.jsonl`. Pi builders stream with `--mode json`; new descendant processes count as builder activity; stop kills the whole live tree; held runs keep worktrees through sweep. Review rounds 2+ are scoped to prior findings and the changed hunks. |",
  "standards.md": "Use the [Vocs Code glossary](../../docs/GLOSSARY.md) to align terminology across phases. It defines",
  "docs/GLOSSARY.md": "# Vocs Code glossary",
  "AGENTS.md": "## Report tight\n" +
    "\n" +
    "Use this fixed order in every final task report and PR description, even for read-only work or when no skill loads. Use bullets, not process narration. Skill results feed the relevant field; don't send a second final report. Intermediate questions and artifacts keep their own format.\n" +
    "\n" +
    "- **Task** — One line stating what was asked.\n" +
    "- **Done** — Outcomes and decisions, with reasons where useful; say what remains if incomplete.\n" +
    "- **Files** — Changed files grouped by purpose, or `None`.\n" +
    "- **Verification** — Exact checks and results, including anything required but not run and why. For read-only work, cite what you checked, or say `Not applicable` if there was nothing to verify.\n" +
    "- **PR** — Actual status and link; if left open, say why. Use `None` if no PR exists.\n" +
    "- **Notes** — Out-of-scope findings or follow-ups; omit if empty.\n" +
    "\n" +
    "Label GitHub links with the repo, destination type, and identifier so readers can tell where they go without clicking (for example, `VocsCode · Actions run 12345`). Use `#` followed by digits in GitHub text only for an intended issue or PR reference.\n" +
    "\n" +
    "## End excerpt",
  "merge.md": "# Merge policy — Vocs Code\n" +
    "\n" +
    "- **Base branch:** `develop` for ordinary integration PRs; use your own agent branch (`<agent>/<slug>`).\n" +
    "- **Before push:** Apply the [local lint requirement](../../docs/TESTING.md#verification-tiers),\n" +
    "  including for follow-up fixes.\n" +
    "- **Title:** Follow the [Conventional Commits rules](../../docs/RELEASING.md#conventions-that-feed-the-bot).\n" +
    "- **PR body:** Follow [Report tight](../../AGENTS.md#report-tight); put the verdict line and\n" +
    "  evidence in **Verification**. If required proof is missing, open or keep the PR as a draft\n" +
    "  (`gh pr create --draft`); mark it ready only after verifying the final patch, except for checks\n" +
    "  covered by a valid [owner waiver](../../docs/RELEASING.md#owner-waiver-for-manual-live-checks).\n" +
    "  Keep `INCONCLUSIVE` and link the waiver comment in **Verification**.\n" +
    "- **Readiness (report-only pilot):** Before merging, run `node scripts/pr-readiness.mjs check` (see\n" +
    "  the [header](../../scripts/pr-readiness.mjs) for inputs) and put its result line in the PR's\n" +
    "  **Verification**. `NOT READY` is a finding to resolve or explain, not an automatic block.\n" +
    "  Readiness does not change branch protection or substitute for human approvals, review, or required\n" +
    "  GitHub checks.\n" +
    "- **Method:** Follow RELEASING.md's head-matched squash after meeting the integration PR rules below:\n" +
    "  `gh pr merge <n> --squash --match-head-commit <sha> --subject \"<conventional title>\"`, using the\n" +
    "  reviewed head that meets those rules. The `node scripts/pr-readiness.mjs merge` helper with\n" +
    "  `--expect-head <sha>` is not required and still refuses `NOT READY`. With a valid waiver, use the\n" +
    "  regular head-matched squash above once all other gates are met. From a worktree, delete the remote branch\n" +
    "  separately after confirming the merge.\n" +
    "\n" +
    "## Policy: auto\n" +
    "\n" +
    "Follow the [integration PR rules](../../docs/RELEASING.md#merging-integration-prs), including human\n" +
    "holds and the CI recovery loop. Apply `vmerge`'s verdict and review checks as evidence for that\n" +
    "policy; re-enter verification and review for CI fixes, then return to the check watch on the new head.\n" +
    "For this repo, a valid owner waiver overrides `vmerge`'s `INCONCLUSIVE` hold only for the named\n" +
    "manual live checks. The verdict stays `INCONCLUSIVE`; the remaining evidence, review, and waiver\n" +
    "must all apply to the PR head being merged.\n" +
    "\n" +
    "Ship, release-bot, and sync-back PRs are outside `vmerge`; follow\n" +
    "[Shipping a release](../../docs/RELEASING.md#shipping-a-release).\n" +
    "",
  "feature-map.md": "  git show <base>:scripts/check-plan.mjs > <tmp>/check-plan.mjs &&\n" +
    "    node <tmp>/check-plan.mjs --repo . --base <sha> --candidate <sha>",
};

const layoutScript = fileURLToPath(new URL('../skills/vcore/scripts/overlay.mjs', import.meta.url));

test('OB-11 keeps a legacy repo overlay until a real modern overlay file appears', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'playbook overlay '));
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
  for (const file of ['standards.md', 'feature-map.md', 'merge.md']) put(legacyRepo, file, hostFixture[file]);
  assert.deepEqual(layers(), [legacyHome, legacyRepo]);
  const [personal, project] = layers();
  assert.equal(readFileSync(path.join(personal, 'standards.md'), 'utf8'), 'personal standards');
  for (const file of ['standards.md', 'feature-map.md', 'merge.md']) {
    assert.equal(readFileSync(path.join(project, file), 'utf8'), hostFixture[file]);
  }
  mkdirSync(modernHome);
  put(modernRepo, 'policy.json', '{}');
  put(modernRepo, 'notes/.gitkeep', '');
  assert.deepEqual(layers(), [modernHome, legacyRepo]);
  put(modernRepo, 'formal/nested/check.md', 'modern check');
  assert.deepEqual(layers(), [modernHome, modernRepo]);
});
