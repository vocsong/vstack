# Deterministic engineering and continuous improvement

Status: VS0 to VS2 implemented; VS3 schema and ingest built, and a first real record from Vocs Code ingests (sections 14 and 15) · proposed 2026-12-08 · split out of the Vocs Ecosystem master specification v0.3.0 (its
Appendix V) and checked against vstack 0.3.0 at `b5cb3bf` · amendments in
[section 12](#12-review-amendments), plan in [section 13](#13-implementation-plan) · tracked in
[vstack · Issue 30](https://github.com/vocsong/vstack/issues/30)

Scope: the vstack CLI, schemas and playbooks. This document authorizes no hook, enforcement or
policy change by default, no live model call and no change to the trusted-base rules.

This is the component specification for taking vstack from exact-candidate verification to a
deterministic improvement loop: an audit, control records, ratchets, and evaluation of the judgment
that cannot be encoded. The ecosystem-wide rules it sits under are in the Vocs Ecosystem master
specification (chapter 11 and section 20.4), kept in the private `vocsong/vocs.io` repository at
`docs/architecture/ECOSYSTEM.md`. The AEVF methodology itself is
[`docs/AEVF_v1.0_Agentic_Engineering_Verification_Framework.pdf`](../AEVF_v1.0_Agentic_Engineering_Verification_Framework.pdf).

How to read it:

- Section _n_ here is section V*n* of the master specification. The `V` prefix is dropped because
  V0 to V4 are vstack's risk classes.
- A chapter number with a decimal point such as 11.2, and "Appendix H", refer to the master
  specification. Appendix H is now the
  [Context Engineering Engine specification](https://github.com/vocsong/VocsCode/blob/develop/docs/specs/2026-12-08-context-engineering-engine.md)
  in VocsCode.
- Where an amendment in section 12 and an earlier section disagree, the amendment wins.

---

**Provenance:** Reconstructed from the 8 December 2026 architecture discussion of Lauren's AIE engineering principles. The seven layers, control-promotion loop, command families, priorities and maturity progression are recovered from that discussion. The exact complete original post and full prior answer were not available; the detailed schemas, acceptance cases, milestone names and thresholds below are new integration design proposals, not attributed quotations or owner-approved implementation details. No external product comparison is included.

**Target:** `vocsong/vstack`, with optional consumers in VocsCode, Vocs Bots, Vocs Compute and Context Lab. Preserve the current CLI and trust boundary. This appendix authorizes no code changes, production execution, credential use or policy activation. Where chapter 11 or the existing trusted-base policy conflicts with a proposed implementation detail, hold the change for review.

## 0. Product outcome and non-goals

VStack should help an engineering team turn repeated agent mistakes into enforceable, reusable engineering controls. It complements the existing AEVF exact-candidate verification model, rather than replacing it. The desired result is a repository where the correct change is increasingly easy to make and incorrect changes increasingly difficult to express, execute or deliver. Reduce avoidable model judgment and context overhead without treating lower token count as proof of correctness. Preserve genuine engineering judgment where it is needed: deciding requirements, trade-offs, architecture and ambiguous failure remediation. Evaluate those remaining judgment tasks explicitly.

Non-goals: a new agent harness, universal formal verification, automatic repository rewrites, a mandatory hosted service, a replacement for compilers/test runners, new merge authority, or a claim that passing checks proves absence of all defects. A team may adopt an individual control or playbook without adopting Vocs Code, bots, cloud or microVMs. Avoid adding abstractions and tools where simpler existing language/compiler/repository controls suffice.

## 1. Seven engineering layers

| Layer | Goal | Example mechanisms (choose per project) | Observable evidence |
|---|---|---|---|
| Codebase shape | Make the right change the easy change | Types/refinement types, illegal states unrepresentable, deep modules, clear boundaries, dependency inversion, schema/code generation, AST codemods and templates | Compiler rejects invalid states; dependency fixtures; semantic-preserving refactor tests |
| Static analysis | Reject invalid changes without execution | Type checking, linting, custom AST rules, architecture dependency rules, security scanning, policy-as-code, forbidden imports and API contracts | Versioned rule, positive/negative fixtures, scoped report and deterministic exit status |
| Testing | Detect behavioral and integration errors | Unit, contract, integration, E2E, regression, property-based, differential, mutation, fuzz and golden tests | Test reports, replay red on base and green on candidate, mutation detection, coverage of specified properties |
| Formal methods | Verify selected critical invariants | State-machine models, model checking, SMT assertions, symbolic execution, protocol and concurrency invariants | Model/spec digest, assumptions, bounds, proof or counterexample; state limitations explicit |
| Runtime verification | Detect invariant violations under actual execution | Assertions, contract validation, policy enforcement, structured telemetry, simulation, health and resilience checks | Sanitized traces, reproducible violation fixtures, incident evidence, explicit environment and monitoring scope |
| Engineering feedback loop | Convert failures into durable improvements | Root-cause analysis, control promotion, violation baselines, debt ratchets, periodic audit, controlled remediation and post-adoption measurement | Reviewed incident-to-control links, baseline delta, approved policy revision and effect measurements |
| Agent judgment and skill evaluation | Validate rules or skills that cannot yet be encoded as deterministic constraints | Held-out evaluation suites, instruction adherence checks, model/harness/skill comparisons, human scoring where necessary | Versioned experiment, repeated trials, independently graded task outcomes, token/latency/intervention measures |

These layers are complementary, not a mandate to implement every technique. Start with the lowest-cost effective control. Runtime verification must not be confused with production observability: qualify a test environment before using operational traces, and use sanitized local evidence rather than automatically ingesting prompts or sensitive source. Formal tools are language/domain-specific adapters; an incomplete proof, timeout or bounded model is not an unconditional success.

## 2. Control promotion lifecycle

```text
Observed failure / recurring friction / audit finding
    -> Capture evidence and exact scope
    -> vretro: root cause and severity (not just symptom)
    -> Is the intended behavior enforceable in code or tooling?
       yes -> choose a type, invariant, static rule, test or runtime check
       no  -> retain or refine a rule/skill; design a judgment evaluation
    -> propose minimal change and reproduce the original failure
    -> prove positive and negative fixtures against trusted baseline
    -> independent review / explicit approval as required
    -> land policy and implementation through normal repository gates
    -> measure regressions, false positives, overhead and outcome quality
    -> retire redundant instruction only after equivalent coverage is proven
```

Capture an occurrence identifier, source (review, CI, production incident, agent trace or owner report), repository and revision, redacted reproduction/evidence digest, intended invariant and severity. Root cause must distinguish missing requirement, bad implementation, insufficient test, flaky check, unsuitable tooling, poor context or a genuinely ambiguous decision. A model recommendation is advisory and cannot mint an approved control. Duplicate observations should link to one control rather than spawn conflicting rules.

Example: an agent repeatedly allows a Job Session to bypass a workspace grant when resuming. Propose a typed admission envelope with a required grant reference and controller generation, reject a missing or revoked grant in the trusted gate, and add stale-generation and restart tests. A prompt such as "always check the grant" remains until equivalent enforcement is demonstrated. Do not delete the requirement or assume types alone cover the authorization race.

Control states: `observed`, `triaged`, `proposed`, `validated`, `approved`, `active`, `retired`, `rejected`. A proposal is evaluated against a pinned base policy, never its own weakened criteria. A candidate may propose a new control, but enforcement for that candidate remains under the trusted base policy plus independent approved checks. Changes to control configuration, baseline, grader, reviewer trust or verification code require protected review. A subsequent authorized policy revision activates a new control. Retired controls keep evidence and rationale; replacement requires coverage equivalence or explicit risk acceptance.

## 3. Control registry and deterministic ratchets

A control is a versioned, inspectable rule that defines the intended constraint, enforcement mechanism, scope, evidence and ownership. A registry can extend the existing `.vstack/policy.json` and protected overlays through a compatible schema; do not invent a competing source of truth. Keep generated check inventory separate from owner-approved policy. Proposed record:

```json
{
  "schemaVersion": 1,
  "id": "C-SESSION-GRANT-001",
  "version": 1,
  "layer": "static-and-runtime",
  "intent": "A resumed job cannot acquire broader workspace authority",
  "scope": {"paths": ["engine/**"], "risk": "V4"},
  "enforcement": {"adapter": "repo-check", "checkId": "session-grant-invariant"},
  "evidence": {"reproRef": "sha256:<digest>", "positiveFixtureRef": "sha256:<digest>", "negativeFixtureRef": "sha256:<digest>"},
  "ownerRole": "repository-maintainer",
  "policyRef": "sha256:<trusted-policy>",
  "state": "proposed"
}
```

Ratchets allow a repository to reduce existing debt without creating new violations. Compare normalized findings against a trusted, versioned baseline; use stable fingerprints based on rule version, path/semantic identity and violation shape, not raw line number alone. Fail new violations or severity increases, detect moved/renamed violations rather than reset counts, and allow genuine removals. Track approved exceptions with scope, expiry, owner and justification. Baseline changes are separate protected operations, not a mechanism for the candidate to waive its own errors. Tool upgrades can change finding identities; validate migration using fixed fixtures and review the old/new diff before replacing the baseline. For non-comparable baselines or missing evidence return a blocked result, never PASS. Critical vulnerabilities or invariants may be non-ratchetable and require immediate remediation, depending on trusted policy.

Example: a legacy repository has 120 unsafe dependency edges. Start from a reviewed inventory. A candidate removing five edges and adding none passes the ratchet (subject to all other checks). A candidate removing five but adding one new unsafe edge fails even if the aggregate count falls. A later authorized baseline reduction records the actual 115-edge inventory. A candidate that changes the scanner, exclusion patterns or baseline cannot make its own evaluation green.

## 4. Proposed CLI, playbooks and execution integration

All verbs below are **proposed extensions**, not existing CLI commands. Use stable machine-readable results, bounded timeouts, explicit versions and documented exit semantics compatible with `plan`, `verify`, `attest`, `gate`, `replay` and `onboard`. Start with read-only discovery and advice before enforcement or mutation. Prefer adapters to existing compiler/linter/test tools over reimplementation.

| Wave | Command | Responsibility |
|---|---|---|
| First | `vstack audit` | Inventory language/toolchain, architecture, policies, checks, test coverage and known failures; report unknowns and provenance, do not edit |
| First | `vstack recommend` | Suggest minimal high-leverage controls with rationale, affected paths, effort, expected benefit and verification plan; deterministic report where possible, optional authorized judgment clearly labeled |
| First | `vstack controls` | Inspect/list control records; propose, validate or retire through protected workflow; no self-approval |
| First | `vstack ratchet` | Compare findings against approved baseline and emit new/removed/worsened/unknown outcomes; no automatic baseline relaxation |
| First | `vstack eval` | Run or ingest repeatable agent/skill/model/harness experiments; explicit provider route and budget; offline fixtures by default |
| Second | `vstack doctor` | Check versions, trust/configuration, adapters, fixture readiness and evidence completeness without inference or secrets |
| Second | `vstack mutate` | Orchestrate mutation test adapters; assess whether tests detect seeded behavioral defects; never mutate production working tree in place |
| Second | `vstack formal` | Execute qualified formal-analysis adapters; record assumptions, bounds and proof/counterexample outcomes |
| Second | `vstack metrics` | Aggregate scoped evidence and measured outcome trends; distinguish observed, estimated and unavailable metrics |
| Third | `vstack simulate` | Execute controlled deterministic scenarios, fault injection or runtime-invariant fixtures in disposable environments |

Extend `vsetup` to discover relevant enforceable controls and suggest a minimally sufficient policy for the repository's risk and maturity; do not silently modify hooks or enable strict mode. Extend `vretro` to cluster failures, diagnose root causes and produce control proposals. `vfeature`, `vbugfix`, `vrefactor`, `vverify`, `vreview` and `vmerge` consume eligible reports through existing trust gates. Retain current global/per-repo overlays and trusted-base policy; ensure advisory skill suggestions cannot override enforced requirements.

Execution is optional through the contract in section 11.1. A pure audit, static analysis, formal check or deterministic CI job does not require a model subscription. If a candidate or test command is untrusted, enforce the required compute security profile and avoid ambient secrets. The independent controller remains outside the candidate's write authority, even when all execution takes place inside a microVM. Do not publish evidence simply because an agent process exited successfully.

## 5. Evaluating the irreducible judgment layer

Use versioned representative tasks and held-out cases covering planning, adherence, coding, review, remediation and non-code decisions. Pin repository snapshot, test fixtures, harness and adapter version, model route, reasoning, context profile, tools, permission profile, skill/rule revision and evaluator version. Run controlled comparisons using matched configurations and multiple trials; vary one factor or use a declared factorial design. Keep baseline and candidate runs independent; avoid evaluation leakage, unapproved live spend, cherry-picked examples and conclusions from one success. Require independently graded correctness; failed, blocked and unsupported runs are reported separately. Set sample size, success thresholds and budget before the experiment; no universal threshold is imposed here.

| Metric family | Example observations |
|---|---|
| Engineering quality | Correct completed tasks / attempted tasks, defects, regression rate, exact candidate AEVF verdicts |
| Instruction fidelity | Scope adherence, protected file/action violations, approval and policy compliance |
| Efficiency | Input/output tokens and cached tokens where measured, model calls, tool calls, elapsed time, resource use |
| Human effort | Clarifications, interventions, review corrections, manual remediation |
| Control quality | False positives/negatives on labeled fixtures, detected mutations, escaped defects, check flakiness and runtime overhead |

Report distributions, failure categories and uncertainty, not only averages. Optimize cost and tokens only conditional on acceptable outcome quality and safety. A passing skill evaluation is evidence for that evaluated setting, not permission to generalize to every harness/model. Context Lab in Appendix H owns context assembly experiments; VStack owns engineering-task, rule and skill evaluation contracts. Both may use the same Vocs Compute runner and measurement schema, but must identify the variable under test and avoid duplicate benchmark storage or conflicting score authorities. Evaluate context profiles using independent engineering evidence where applicable; an agent's self-rating cannot substitute for a trusted check.

## 6. Engineering maturity progression

This `VM0` to `VM5` model describes **VStack adoption maturity**, not the context engineering milestones (`CTX-M0` to `CTX-M9`), nor the V0-V4 engineering risk classes or the isolation profiles. The final level name is a proposed reconstruction; maturity is an advisory assessment, never a delivery gate by itself.

| Level | Description | Evidence expected |
|---|---|---|
| VM0 Ungoverned | Ad hoc development; inconsistent expectations | Inventory only; missing controls visible |
| VM1 Instruction-driven | Written conventions, playbooks and agent instructions | Reviewed requirements and repeatable workflows |
| VM2 Check-driven | Automated tests, lint, static analysis and explicit verification | Reproducible pass/fail fixtures and protected gate |
| VM3 Structure-driven | Codebase and APIs encode desired invariants | Demonstrated compile-time/runtime rejection of invalid states, architecture constraints |
| VM4 Evidence-driven | Candidate-bound, independently validated controls and evaluated residual judgment | Trusted evidence, replay, independent review and measured evaluations |
| VM5 Continuously improving | Repeated failure becomes a verified control or evaluated skill; effectiveness measured over time | Incident-to-control traceability, debt ratchets, controlled adoption and retirement, outcome trends |

Assess maturity per domain and risk, not as a single gamified ranking. A small low-risk repo can reasonably stop at VM2; critical protocols may require additional formal/runtime controls independently of overall maturity. Do not create unnecessary complexity just to increase a score. Maturity claims require evidence of actual enforcement, not merely a policy file or installed tool.

## 7. Optional Vocs Bots engineering stewardship workflow

A persistent Vocs Bot may be configured as a repository improvement coordinator. It consumes scoped incident/CI evidence and calls the standalone VStack audit/retrospective interface, proposes bounded controls, delegates implementation and independent verification, and reports results to the owner. The workflow is optional; VStack is useful without any bot. It is not a new product, and does not activate the existing default-off Bots preview or authorize scheduled/live work.

1. Owner enables a scoped stewardship objective for a registered repository, with read grants, approved schedule or explicit trigger, route, compute limits and proposal-only default.
2. Bot requests a Job Session to collect a bounded evidence packet from existing CI/AEVF records and project knowledge, not unrestricted transcripts or secrets. The workflow deduplicates by immutable incident/finding references.
3. VStack audits and `vretro` proposes a control or evaluated rule change with reproduction, scope, expected benefit and costs. No autonomous change to trusted policy, production access or publication is implied.
4. If authorized, delegate a code or tooling improvement to a separate isolated Job Session against an exact base. A separate verifier independently evaluates the candidate under trusted base policy, using clean compute and separate identity as required.
5. Return an evidence bundle and recommendation; owner or separately authorized delivery policy decides whether to approve/publish. Protected control and baseline changes cannot be approved by the proposing bot or its children. Adoption and subsequent measurement are independent stages.
6. Record approved lessons in project knowledge through governed promotion. Follow-up monitoring and periodic audits require explicit schedule and grant; stop on revocation, uncertainty, repeated failure, exhaustion or missing isolation. Never let the bot self-modify its permissions, persona, skills, policies, schedule or budgets based solely on an evaluation result.

The workflow runtime owns scheduling, retries, idempotency, completion and stop; Vocs Engine owns sessions; Vocs Compute owns placement; VStack owns policy/evidence semantics; Vocs Intelligence stores governed project observations. An external agent may call the same scoped interfaces without installing Vocs Bots.

## 8. Integration contracts, storage and trust

Reuse candidate-bound evidence (11.2), job receipts (master specification chapters 6, 7 and 13), execution requirements (9), governed memory (12) and delegated identities (15). A proposed `ControlObservation` and `ControlProposal` use owner/project IDs, exact revision and policy digest, source/evidence refs, normalized risk, requested scope, state, reviewer and immutable provenance. A `RatchetReport` binds base and candidate, scanner/rule configuration digests and the approved baseline digest; output lists findings by stable identity, outcome and reason. An `EvalRun` records suite/version, compared profiles, environment, input snapshot, evaluator digest, repetition count, outcomes and optional sanitized measurement refs. Retain unknowns and unavailable fields, never invent metrics.

Keep repository control manifests and reviewed policy versioned; trusted verifier state and signing keys outside the candidate workspace; ephemeral test artifacts in isolated execution; only explicitly authorized sanitized results in the cloud or shared collections. The gateway may route jobs and references; it must not become an unrestricted central store of evaluation prompts or source. Adopt versioned schemas, fixtures and backward-compatible optional fields before cross-repo integration. New CLI commands must use deterministic output for deterministic checks, explicit advisory labeling for LLM-generated recommendations and no hidden network or credential use.

## 9. Dependency-gated implementation workstream

| Stage | Deliverable | Acceptance / dependency |
|---|---|---|
| VS0 Baseline | Pin current VStack repository revision, inventory existing policies, commands, adapters, hooks and evidence schema | Existing demos, tests and verification pass; identify overlap rather than duplicate |
| VS1 Audit and recommendation | Read-only inventory, `vretro`/`vsetup` enhancements, minimal control proposals | Synthetic repos produce stable inventory and explain recommendations; no writes or inference unless explicitly enabled |
| VS2 Controls and ratchets | Control lifecycle, protected baseline and delta comparison | New/worsened violations fail, removed allowed; candidate tampering and unstable identity block; existing AEVF behavior unchanged |
| VS3 Evaluation | Versioned offline suite, outcome schema, optional controlled live experiments, Context Lab interop | Reproducible scripted fixtures, fair comparisons, independent grader, explicit route and spend approval for live |
| VS4 Advanced adapters | Doctor, mutation, formal verification, metrics, simulation in approved priority order | Each tool independently qualified; missing tools/timeouts and bounded proofs reported correctly |
| VS5 Optional ecosystem integration | Vocs Compute execution provider, evidence handoff, optional stewardship workflow | Qualified runner and bot route, scoped grant, independent verification, no self-approval; no required cloud or desktop dependency |

The first-wave commands correspond to VS1-VS3, the second wave to the first VS4 adapters and the third to simulation. This workstream can proceed independently of the Rust pilot and cloud gateway. Integrate only after the relevant component-specific gates and separately approved policy changes; preserve existing source and release ownership. First PR recommendation: a read-only repository audit and control-proposal report grounded in the current trusted policy, synthetic fixture tests and no automatically activated hook, new inference, or repository rewrite.

## 10. Verification and acceptance cases

| ID | Required observed outcome |
|---|---|
| VS-T01 | Existing standalone plan/verify/replay/gate behavior and exact-candidate policy tests remain green without Vocs Code, Docker or cloud |
| VS-T02 | Audit on a synthetic repository is reproducible and read-only, marks unsupported analysis as unknown, never runs a discovered script merely to inventory it |
| VS-T03 | A known repeated failure produces a scoped proposal and negative fixture; proposal cannot become active through agent text or a self-issued attestation |
| VS-T04 | Positive fixture passes, negative fixture fails; red/green replay binds exact revisions and trusted control version |
| VS-T05 | A ratchet allows removal, rejects a new violation despite falling count, detects severity increase and refuses unauthorized baseline edits |
| VS-T06 | A moved finding, scanner version change or missing baseline cannot silently clear debt; comparison is validated or blocked |
| VS-T07 | Candidate edits to protected policy, grader, control manifests or verification tooling cannot alter their own acceptance criteria |
| VS-T08 | Evaluation comparison pins fixtures, profiles and grader; records repeated outcomes, missing usage and quality; no live calls without authorized route and budget |
| VS-T09 | Mutation/formal/simulation adapters distinguish a detected fault/counterexample from timeout, unsupported analysis and bounded proof |
| VS-T10 | Optional cleanroom execution uses exact candidate, verified environment and exported evidence; absent required isolation blocks without fallback |
| VS-T11 | Bot proposes improvement from allowed evidence; cannot access another repo, widen scope, approve its own change or bypass delivery controls |
| VS-T12 | Retiring a redundant instruction requires demonstrated equivalent enforcement; regression or revoked control is surfaced and can be rolled back through protected review |
| VS-T13 | Metrics exclude raw prompts, secrets and unauthorized cross-project data; local operation and opt-out remain available |
| VS-T14 | Context Lab and VStack eval references are versioned and distinguish context effects from skill/control effects; no double-counting or automatic promotion |

Tests are proposed acceptance criteria, not passed tests. Maintain per-repo fixture evidence, use AEVF for actual implementation changes, and independently review the first enforcement release. The design does not require every project to adopt formal methods, mutation tests or all layers.

## 11. Open decisions and evidence status

Confirm exact current command inventory and protected policy schema at VS0; determine language-specific adapters, baseline fingerprint strategy, criteria for retirement, severity exceptions, measurement cadence, privacy and retention, evaluation datasets and statistical gates, and how skill experiments share metadata with Context Lab. Decide whether stewardship is a bot preset, workflow template or both only after the existing Vocs Bots preview is independently qualified. Any policy-mutating CLI or remote/scheduled bot operation requires separate review and activation. No comparison to or dependency on another persistent-agent platform is part of this proposal.

Sources: the owner's supplied Lauren AIE discussion excerpt and recovered prior VStack enhancement summary, 8 December 2026; current [VStack README](https://github.com/vocsong/vstack/blob/main/README.md) and [installation and integrity requirements](https://github.com/vocsong/vstack/blob/main/docs/install.md), inspected in this conversation. The full X post and verbatim prior proposal were not independently retrieved; do not treat newly elaborated examples as Lauren's own wording. The existing exact-candidate, trusted-base and no-merge/no-deploy rules remain authoritative. No repository edits, code implementation, live evaluations or model calls were carried out in preparing this appendix.

## 12. Review amendments

Findings from checking this specification against vstack 0.3.0 on 8 December 2026. Where an
amendment and an earlier section disagree, the amendment wins.

| ID | Amendment | Why |
| --- | --- | --- |
| A01 | **Section numbers drop the `V` prefix.** Section _n_ here is V*n* in the master specification. | V0 to V4 are vstack's risk classes; a section called V2 would mean two things in this repository. |
| A02 | **Engineering layers are named, not numbered.** They map onto the verification layers like this: static analysis runs as L0 checks; testing runs as L1 tests and L2 runtime checks; formal methods run as L3 checks. Codebase shape, runtime verification, the feedback loop and judgment evaluation have no verification-layer number. | vstack already uses L0 to L3 for verification layers, so "layer 3" would mean both testing and formal checks. |
| A03 | **Build on the playbooks that exist.** `vretro` already reads run records, PRs and CI, looks for repeats, and proposes fixes in the order structure, automated check (including a ratchet with a baseline), test, then text, and it proposes deleting rules that can no longer be broken. Section 2's lifecycle is that loop with a durable record: the control registry stores what `vretro` proposes and what the owner approved. `vformal` already builds an L3 check, proves it against a broken variant and states its bounds; `vstack formal` runs and records those registered checks and is not a second way to author them. `vsetup` writes the overlay and takes the audit as input. `vmerge` exists. | Appendix V was written without access to the playbooks and treats `vretro` and `vsetup` as proposed seams. |
| A04 | **`audit` is not `inventory`.** `vstack audit` lists a repository's controls and gaps. `src/inventory.mjs` compares passing-test inventories during `verify`. Keep "inventory" for the second in code and documentation. | Section 4 describes the audit as an inventory, which is already the name of a different mechanism. |
| A05 | **Command waves are first, second and third.** | The master specification called them P0 to P2, which also name its ecosystem phases. |
| A06 | **Maturity levels are `VM0` to `VM5` only.** | The M0 to M5 aliases collide with the context milestones. |
| A07 | **Isolation profiles are named values:** `native`, `container`, `microvm`, `cleanroom` (master specification 9.3). | They were S0 to S3, which also name slices in several component specifications, and the value appears in schemas. |
| A08 | **vstack owns the shared evaluation record** (`schemas/eval-run.schema.json`). Its first producer is Vocs Code's context benchmark runner (slice CE3 of the Context Engineering Engine specification). `vstack eval` starts as ingest and compare; running experiments itself comes later, if it is needed at all. `EvalRun` in section 8 and Vocs Code's `ContextExperimentRun` are one record with a field naming the variable under test. | Two harnesses for repeated, graded runs were specified, and neither named who owns the record. |
| A09 | **The first real ratchet consumer is Vocs Code's `tests/static-budget.test.ts`,** a hand-kept ratchet today. Porting its counts to a `vstack ratchet` baseline is the proof that fingerprints survive a real repository. | Section 10's cases use synthetic repositories only. |
| A10 | **AEVF ownership is settled.** `vocsong/AEVF` was renamed to this repository and redirects here, and the methodology PDF is in `docs/`. | The master specification listed the AEVF repository as unreadable and its ownership as open. |

## 13. Implementation plan

Paths below are proposed ownership boundaries, not existing files.

| id | slice | depends on | owns | acceptance |
| --- | --- | --- | --- | --- |
| DI1 | Baseline (stage VS0) | — | a baseline section in this document: commands, playbooks, schemas, policy fields and hooks at a pinned revision, with every overlap named | VS-T01 green at that revision; no code change |
| DI2 | `vstack audit` and `vstack recommend`, read-only (stage VS1) | DI1 | `src/commands/audit.mjs`, `src/commands/recommend.mjs`, `src/audit/**`, `schemas/audit.schema.json`, synthetic repositories under `test/fixtures/audit/**` | VS-T02, VS-T03 |
| DI3 | Control records and `vstack ratchet` (stage VS2) | DI2 | `schemas/control.schema.json`, `schemas/ratchet-report.schema.json`, `src/commands/controls.mjs`, `src/commands/ratchet.mjs`, the fingerprint module, the static-budget port (A09) | VS-T04 to VS-T07 |
| DI4 | Shared evaluation record and `vstack eval` ingest (stage VS3) | DI1, and a producer (CE3 in VocsCode) for the ingest half | `schemas/eval-run.schema.json`, `src/commands/eval.mjs` | VS-T08, VS-T14 |

Ready first: DI1. Then DI2, then DI3. DI4's schema can start as soon as DI1 is done; its ingest half
waits for a producer. Stages VS4 and VS5 get their own slices when DI3 has shipped.

- [x] DI1 Baseline — [section 14](#14-baseline-vs0)
- [x] DI2 `vstack audit` and `vstack recommend` — [section 15](#15-as-built-vs1-to-vs3)
- [x] DI3 Control records and `vstack ratchet` — [section 15](#15-as-built-vs1-to-vs3)
- [x] DI4 Shared evaluation record and `vstack eval` ingest — [section 15](#15-as-built-vs1-to-vs3).
  A record from the real producer, Vocs Code's context benchmark runner (CE3,
  [VocsCode · PR 956](https://github.com/vocsong/VocsCode/pull/956)), ingests cleanly: as declared,
  with trusted pins, and through the CLI.

## 14. Baseline (VS0)

Pinned at `078fb77da2e8e194e6e2224e6ff135c285212022` (vstack 0.3.0, `main` on 9 December 2026).

**VS-T01 at that revision**, in a clean detached checkout on Windows 11 with Node 22.23.5:
`npm run check` exit 0 (55 modules), `npm run demo` exit 0, `node --test` exit 0 with 477 tests,
477 pass, 0 fail, 0 skipped, 0 todo. The checkout was still clean afterwards. No Vocs Code,
Docker, cloud or model was used.

| Surface | At the pinned revision |
| --- | --- |
| CLI commands | `plan`, `verify`, `gate`, `attest`, `replay`, `onboard` (`cli/vstack.mjs`); exit codes 0 `PASS` to 6 `PASS_WITH_EXCEPTIONS` (`src/exit.mjs`) |
| Playbooks | `housekeep`, `varchitect`, `vbugfix`, `vcore`, `vfeature`, `vformal`, `vgrill`, `vmerge`, `vredesign`, `vrefactor`, `vretro`, `vreview`, `vsetup`, `vslice`, `vspec`, `vstack`, `vstack-install`, `vverify` |
| Schemas | `policy`, `task`, `attestation`, `report` (all version 2) |
| Policy fields | `version`, `protected`, `rules`, `fallback`, `checks`, `keys`, `independence`. A check has `id`, `kinds`, `level`, `controls`, `source`, `argv`, `timeoutMs`, `report`, `minTests`, `inputs`, `needs`, `attestedBy`, `procedure`, `waivable`, `links`, `inventory`, `description`, `rationale`. A rule has `id`, `level`, `require`, `approvals`, `ci`, `paths`, `description`, `rationale`. Check kinds include `formal`. |
| Hooks and adapters | `src/hooks/pre-push.mjs`, `src/hooks/claude-stop.mjs`, `src/hooks/pi-extension.mjs` with `src/hooks/guard.mjs`; the stdio MCP server (`plan`, `verify`, `gate`, `status`, `report`); the onboarding workflow controller. All are installed per project by onboarding; none is on by default. |
| Evidence | Signed reports and attestations, carry records (`src/carry.mjs`), check fingerprints (`src/fingerprint.mjs`), the passing-test inventory (`src/inventory.mjs`), replay, and the learning loop's run history (`src/history/`). |
| Control catalogue | `standards/controls.json`: the 217 AEVF v1.0 control IDs a check may cite in `controls`. |

Overlaps with this specification, named so nothing is built twice:

1. **"Control" already means an AEVF v1.0 catalogue ID** (`standards/controls.json`, the check's
   `controls` field). A control record here is a different thing: a repository-specific constraint
   with an owner and a lifecycle. Records use `C-` IDs, which the catalogue never uses, and live
   under `.vstack/controls/`.
2. **Fingerprints.** `src/fingerprint.mjs` digests a check's definition and inputs for carry. A
   ratchet finding's fingerprint is a separate function in `src/ratchet/baseline.mjs`.
3. **Inventory** (A04). `src/inventory.mjs` keeps its name. The audit never calls it.
4. **Baseline.** `inventory: "baseline"` on a check compares passing tests against the base. A
   ratchet baseline is an approved findings file. Both read the base, never the candidate.
5. **Discovery.** `src/onboard/discover.mjs` reads the working tree to write a policy. The audit
   reads Git objects at a pinned commit and writes nothing; neither calls the other.
6. **Protected paths.** This repository's policy protects `.vstack/**`. The onboarding presets
   do not: they add a `verification-policy` rule that raises `.vstack/**` to V2 (V3 with a
   `policy-owner` approval under `strict`), with `protected: []`. Control records and ratchet
   baselines therefore need no new policy field. Whatever the policy says, a candidate's edits to
   these records never take effect: the ratchet blocks on any change under `.vstack/ratchets/**`,
   and `controls diff` takes every effective state from the base. `vstack recommend` suggests
   protecting `.vstack/**` where a policy does not (`R-PROTECT-CONTROLS`).
7. **`vretro`, `vformal`, `vsetup`, `vmerge`** (A03). `vretro` already proposes ratchets; its
   proposals become observation and control records. `vformal` keeps authoring L3 checks.
8. **Replay.** `vstack replay` already proves red on base and green on candidate for a test.
   `vstack controls prove --replay` reuses that output for a control enforced by a check and
   binds it to the control record, the base and the base policy; it does not run a second replay.

## 15. As built (VS1 to VS3)

Implemented in the pull request that closes [vstack · Issue 30](https://github.com/vocsong/vstack/issues/30).
Operator documentation is [docs/improvement.md](../improvement.md).

| Piece | Where | Acceptance |
| --- | --- | --- |
| `vstack audit` | `src/commands/audit.mjs`, `src/audit/audit.mjs`, `src/audit/tree.mjs`, `schemas/audit.schema.json`; synthetic repositories are built by the tests, not stored under `test/fixtures/audit/` | VS-T02 in `test/audit.test.mjs` |
| `vstack recommend`, observation record | `src/commands/recommend.mjs`, `src/audit/recommend.mjs`, `schemas/observation.schema.json` | VS-T03 in `test/audit.test.mjs` |
| Control record, `vstack controls list`, `diff`, `prove` | `schemas/control.schema.json`, `src/controls/registry.mjs`, `src/commands/controls.mjs` | VS-T03, VS-T04, VS-T07 in `test/audit.test.mjs`, `test/controls.test.mjs`, `test/ratchet.test.mjs` |
| `vstack ratchet`, baseline, findings and report | `schemas/ratchet-*.schema.json`, `src/ratchet/baseline.mjs`, `src/ratchet/compare.mjs`, `src/commands/ratchet.mjs` | VS-T05 to VS-T07 in `test/ratchet.test.mjs` |
| Static-budget port (A09) | `src/ratchet/static-budget.mjs`, `vstack ratchet adapt`, fixture `test/fixtures/ratchet/static-budget.json` | `test/ratchet.test.mjs` |
| Evaluation record, `vstack eval` | `schemas/eval-run.schema.json`, `src/eval/ingest.mjs`, `src/commands/eval.mjs`; a real Vocs Code record at `test/fixtures/eval/` | VS-T08, VS-T14 and the DI4 real-record case in `test/eval.test.mjs` |

Decisions taken while building, within the settled scope:

- **The audit reads one commit, not the working tree.** That makes it byte-reproducible and makes
  running a discovered script impossible rather than merely avoided. A subdirectory workspace
  reads the whole repository. A partial clone or a promisor remote is refused, because reading a
  missing object would fetch it from the remote. Script bodies are reported as SHA-256 digests, since scripts can
  embed credentials.
- **Maturity** reports `level`, which is what the audit itself can show and never goes above
  `VM1`, and `declared`, which is what the declarations would support once enforcement is shown.
  The same pair is given for each policy rule and the fallback (`domains`), judged from the
  checks that domain requires.
- **Only the trusted tree's records count.** `controls diff` reports every effective state from
  the base and lists candidate changes for protected review. A candidate can add a control in
  `observed`, `triaged` or `proposed`. Any change to a control past `proposed` (even one that
  keeps its state), any skipped lifecycle step, an unchanged version or a deletion is a policy
  violation (exit 4), and so is dropping any evidence the base recorded, retirement included. An
  approval must name someone other than the proposer.
- **Fingerprints** hash rule, rule version, path and semantic identity (a metric, symbol or
  dependency edge), never the line or the count. A finding at a new path counts as moved only
  when Git pairs the paths as a rename between base and candidate.
- **The ratchet blocks rather than guesses** when the baseline is missing or invalid, when the
  scanner, its configuration digest or a rule version differs from the baseline, when a baselined
  rule is not reported, when the findings are for another revision, or when the candidate touches
  `.vstack/ratchets/**` or the baseline's `protectedInputs`. That last check compares paths
  case-insensitively, includes submodule pointers, and overrides repository diff config that
  could hide a change. Both the baseline and the findings must carry a configuration digest.
- **Exceptions expire against a clock the candidate cannot set.** By default that is the current
  time, never earlier than either commit. `--evaluated-at` makes a rerun reproducible, and the
  report says which clock was used. Expiry dates must be real calendar dates.
- **Coverage.** Findings may list the files the scanner read. Debt in a file that still exists
  but was not read then blocks instead of counting as removed, so a partial scan cannot clear it.
- **The static-budget port** maps each `(file, metric)` ceiling to one finding and keeps the
  implicit zero for files that are not listed. It refuses a budget whose global ceiling is below
  the per-file sum, so the per-file port is never looser than the original. It also refuses a
  measurement that is empty, missing, or missing a count, and lists every measured file as
  scanned. One difference is deliberate: a renamed file keeps its findings,
  as section 3 asks, where Vocs Code's script checks the new path against zero. On Vocs Code
  `7615741`, Vocs Code's own per-file comparison and `vstack ratchet` against the ported baseline
  agree: 547 files measured, 0 failures, all 242 findings unchanged. Vocs Code can keep its own
  script until it switches to `vstack ratchet adapt` and `vstack ratchet` in its CI.
- **`vstack controls prove`** reads the control from `--revision`, which the controller chooses
  from the protected branch just as it chooses `--base`. When the base already holds the
  control, its enforcement must be unchanged there. A ratchet control is proved with findings
  fixtures. A check control is proved with a `vstack replay` output, which must be `CONFIRMED`,
  bound to `--base`, the base policy digest and the control's check, and show the whole check
  failing on the base and passing on the candidate. A proof binds a control version only through
  the fixture digests that version records. Right outcomes with nothing recorded give `UNBOUND`
  (exit 2), so one replay cannot be relabeled as the proof of another control on the same check.
- **`vstack eval` only ingests.** It blocks a run in any of these cases:
  - its profiles differ in more than the variable under test;
  - it declares that its grader is not independent of the system under test;
  - it made live calls but declares no route, approval or budget;
  - it skipped a planned task, ran an unplanned one, or has a missing or duplicate trial;
  - its grader, suite or task list does not match a trusted `--grader-digest`, `--suite-digest`
    or `--tasks-digest`.

  The pass rate is computed over attempted trials. Without pins, the grader, suite, task list
  and live approval are reported as `declared`: ingest checks that they are there, not that they are
  genuine. Runs are never pooled, and `promotion` is always `none`.

The first real producer is Vocs Code's context benchmark runner. Its record is one experiment with
a single pinned baseline profile, so ingest reports a measurement and no comparison. It leaves token
counts out, because its scripted provider's numbers are synthetic, and reports only the provider's
request count and elapsed time; ingest shows the token fields as unavailable. `ACCEPTED` for that
record means it is well formed, complete against its own plan and consistent with the caller's
pins. It does not show who graded the run. A comparison of two context profiles from that producer
is still to come.

Not built here, and left for a later slice: the proof inputs (findings files and replay output)
come from a trusted runner and are not signed; signing them is left for later. In the same way, an
eval-run record's grader, suite, task list and live approval are declarations. Digest pins bind
the grader, the suite and the task list to values the controller trusts; live approval has no
pin. vstack does not establish who graded a run or who approved its spend. Domain maturity counts
only a rule's `require` list, not checks the planner adds by risk level, so it can understate a
domain.
