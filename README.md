# AEVF: Agentic Engineering Verification Framework

AEVF turns “the agent says it’s done” into a reproducible pass/fail decision. This MVP is a standalone Node CLI. Vocs Code, Claude Code, Pi, Codex, or a CI runner can invoke the same command; no model API, external service, or runtime npm dependency is required.

## Framework specification

[Read the full AEVF v1.0 specification (PDF, 41 pages)](docs/AEVF_v1.0_Agentic_Engineering_Verification_Framework.pdf).

The specification is the **proposed standard**: 217 controls across 15 verification domains, assurance levels V0–V4, lifecycle gates, independent review, evidence and policy, coding-agent integrations, and the implementation roadmap. It is not a certification or a claim that all controls are implemented.

This repository’s **v0.1 MVP** implements the standalone CLI and portable skill. For current behavior and how to run the gate, see [the operator guide](docs/operator-guide.md).

## Try it

With Git and Node.js 22 or newer:

```sh
git clone https://github.com/vocsong/AEVF.git
cd AEVF
npm test
npm run demo
```

The demo builds a disposable Git repository, then checks two committed candidates. The first passes; the second fails its acceptance check. The demo itself exits zero only if both verdicts are correct. Run `node bin/aevf.mjs --help` for the CLI; `npm pack` builds an installable tarball without publishing anything.

## What it checks

1. The runner identifies the exact Git base and candidate. A dirty candidate, non-ancestor base, empty diff, out-of-scope path, or protected path change is blocked. Rename endpoints are checked as separate changed paths.
2. A pinned policy selects cumulative controls. Changed paths can raise, but cannot lower, the task’s requested level.
3. Every acceptance criterion maps to at least one configured check. Missing controls or required reviews block the run.
4. The verifier executes the selected commands and checks the Git snapshot again after each run. Test controls require nonempty, all-passing Node-style TAP totals; optional `minTests` can require a known minimum. A zero exit code by itself is insufficient.
5. A JSON verification report binds the result to the base, candidate, exact policy and task bytes, controls, evidence digests, and signed reviewers. Use the exit code of a fresh trusted invocation, not a report supplied by an agent.

| Level | Cumulative minimum | Signed review |
|---|---|---|
| V0 | Scope and mapped acceptance checks | Not required |
| V1 | Build, lint, types, unit, regression | Not required |
| V2 | Integration, contract, negative | Independent reviewer |
| V3 | Security, resilience | Independent reviewer |
| V4 | Formal, fault, controlled-release check | Independent reviewer and distinct approver |

The table lists control categories, not certifications. An owner must choose meaningful checks for each category. The MVP has no bypass or exception mechanism; an unsupported mandatory check blocks verification.

## Use it on a project

Start with [example policy](examples/policy.json) and [task contract](examples/task.json), then have an authorized owner map real checks and approve the scope. Keep those files outside the candidate checkout. Record their SHA-256 values at approval time in a trusted location. Do not derive the trust pins from files supplied by an untrusted agent at verification time.

```sh
node /trusted/AEVF/bin/aevf.mjs verify \
  --workspace /work/candidate --base "$TRUSTED_BASE_SHA" --candidate "$CANDIDATE_SHA" \
  --policy /trusted/policy.json --policy-sha256 "$POLICY_SHA256" \
  --task /trusted/task.json --task-sha256 "$TASK_SHA256" \
  > /trusted-output/aevf-report.json
```

Pass `--reviews /trusted/reviews.json` when required. Keep output outside the candidate checkout. Exit codes: **0** passed, **1** a check failed, **2** blocked or invalid input, **3** check infrastructure error. For policies, signatures, and integration guidance, see [Operator guide](docs/operator-guide.md) and the [portable agent skill](skills/aevf/SKILL.md).

## Trust boundary

AEVF is a gate, not a sandbox or a deployment authority. Use a trusted verifier and policy, a disposable runner, no signing or production secrets in the test environment, and a protected CI job whose result the candidate cannot alter. A TAP summary is a useful runtime check, not cryptographic evidence that untrusted tests are honest. Keep test inventory, critical assertions, and CI controls under owner review. The JSON report is unsigned; it is not a portable certificate. See the operator guide before gating merges or releases.

Not yet included: live integrations for individual assistants, workflow orchestration and automatic remediation, a verifier service, signed run reports, or a telemetry dashboard. The CLI never merges or deploys.
