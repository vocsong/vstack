/** Render the .vstack/ Markdown overlay files and onboarding PR summary (OB-04). */
export function renderOverlay(discovery, answers, policy, defaultsTaken = []) {
  const mergePolicy = answers.mergePolicy === 'auto' ? 'auto' : 'hold';
  const preset = answers.preset ?? 'standard';
  const checkRows = policy.checks.length
    ? policy.checks.map(c => `| \`${c.id}\` | ${c.kinds.join(', ')} | ${Array.isArray(c.argv) ? `\`${c.argv.join(' ')}\`` : `attested (${c.procedure ?? 'runner evidence'})`} |`).join('\n')
    : '| (none discovered) | — | Add checks to `.vstack/policy.json` |';

  const featureMap = [
    '# Feature map',
    '',
    'L0 and L1 checks are owned by `.vstack/policy.json`. Keep only L2 runtime recipes, stand-ins, and L3 formal areas here.',
    '',
    '## Policy checks (reference)',
    '',
    '| Check ID | Kinds | Command |',
    '| --- | --- | --- |',
    checkRows,
    '',
    '## L2 runtime recipes',
    '',
    '- Add runtime smoke or integration recipes here when your repository has a live service or UI surface.',
    '',
    '## L3 formal candidates',
    '',
    '- None configured yet.',
    '',
  ].join('\n');

  const riskyList = discovery.riskyAreas?.length
    ? discovery.riskyAreas.map(a => `- \`${a.id}\` (${a.level})`).join('\n')
    : '- `.vstack/**` and `.github/workflows/**`';

  const standards = [
    '# Standards',
    '',
    `- Preset: \`${preset}\``,
    `- Discovered ecosystems: ${discovery.languages.length ? discovery.languages.join(', ') : 'generic'}`,
    ...(discovery.instructionFiles.length ? [`- Instruction files: ${discovery.instructionFiles.map(f => `\`${f}\``).join(', ')}`] : []),
    ...(!discovery.claudeImportsAgents ? ['- Note: `CLAUDE.md` does not reference `AGENTS.md`; link or import it so Claude sessions see repo rules.'] : []),
    '',
    '## High-risk paths',
    '',
    riskyList,
    '',
    '## Verification rules',
    '',
    '- `.vstack/policy.json` is the single machine-readable source of required L0/L1 checks.',
    '- Never weaken or remove checks without explicit review and human merge.',
    '',
  ].join('\n');

  const mergeMd = [
    '# Merge policy',
    '',
    `- Base branch: \`${discovery.defaultBranch}\``,
    '- Merge method: squash',
    '',
    `## Policy: ${mergePolicy}`,
    '',
    mergePolicy === 'hold'
      ? 'All pull requests hold for a human merge after verification and review.'
      : 'Squash-merge after independent verification, clean cross-family review, and any policy-advised hosted CI.',
    '',
    '## Hosted CI',
    '',
    'Dispatch `.github/workflows/vstack.yml` on demand when `hostedCi.level` is `suggested` or `required`.',
    '',
    '## Always hold',
    '',
    '- Any loosening or unknown verification change (removing or weakening checks, rules, or hooks).',
    '- Changes to `.vstack/policy.json` or release workflows.',
    '- Package publication, release tags, or GitHub releases.',
    '',
  ].join('\n');

  const defaultsSection = defaultsTaken.length
    ? defaultsTaken.map(d => `- **${d.id}** (${d.source}): \`${JSON.stringify(d.value)}\` — ${d.rationale}`).join('\n')
    : '- (interactive answers supplied)';

  const prBody = [
    '## Onboarding summary',
    '',
    `- **Preset:** \`${preset}\``,
    `- **Ecosystems:** ${discovery.languages.length ? discovery.languages.join(', ') : 'none'}`,
    `- **Checks:** ${policy.checks.map(c => `\`${c.id}\``).join(', ') || 'none'}`,
    '',
    '## Defaults and decisions taken',
    '',
    defaultsSection,
    '',
    '## Files added',
    '',
    '- `.vstack/policy.json`',
    '- `.vstack/feature-map.md`',
    '- `.vstack/standards.md`',
    '- `.vstack/merge.md`',
    ...(answers.installWorkflow ? ['- `.github/workflows/vstack.yml`'] : []),
    '- Project-scoped Claude Stop hook, Pi extension, MCP server config, and pre-push hook wiring.',
    '',
  ].join('\n');

  return { featureMap, standards, mergeMd, prBody };
}
