---
name: vstack-install
description: Use when setting up or upgrading the vstack CLI for Claude Code, Pi or CI. Install an exact approved release outside the project and verify its npm tarball integrity before running it.
---

# Install the pinned vstack CLI

**vstack is not yet published to npm.** These are post-publication instructions. Until an
approved release exists, report the registry install as blocked. Do not substitute a package
merely because it has the same name.

1. Use Node.js 22+ and Git 2.31+. Get the exact npm version and SHA-512 SRI pin (`sha512-…`)
   from a trusted release record or an owner-approved tooling lockfile. In an npm lockfile,
   use the `version` and `integrity` of `packages["node_modules/vstack"]`. Do not generate the
   trusted pin from the registry response you are about to check. Never use `latest` or a range.
2. Run `npm view vstack@<version> dist.integrity` against the approved registry. Compare the
   complete output to the trusted pin. Stop if the lookup fails, the pin is missing, or they
   differ. This checks registry metadata, not the downloaded bytes.
3. The version-pinned global install form is `npm install -g vstack@<version>`. A version pin
   alone does not enforce your independent integrity pin. For a verified global install, use a
   fresh scratch directory **outside the project** and substitute the approved version below:

   ```sh
   npm pack "vstack@<version>" --ignore-scripts
   node -e "const {createHash}=require('node:crypto'); const {readFileSync}=require('node:fs'); console.log('sha512-'+createHash('sha512').update(readFileSync(process.argv[1])).digest('base64'))" "./vstack-<version>.tgz"
   ```

   Stop unless both commands succeed and the computed SRI matches the trusted pin exactly.
   Then install the **same verified file**, not a second fetch by version:

   ```sh
   npm install -g --offline --ignore-scripts "./vstack-<version>.tgz"
   vstack --version
   ```

   Confirm the harness resolves the installed CLI and that it prints the approved version.
   Remove the scratch directory when finished. Do not add the engine, tarball or an npm
   dependency to the target project.
4. In CI, use the **same version and integrity pin** from the trusted controller configuration,
   not from the candidate checkout. Either repeat the verified tarball procedure in runner
   scratch space or use a separate trusted tooling directory with `"vstack": "<version>"`
   as an exact dependency and a committed lockfile with the matching integrity. Run
   `npm ci --ignore-scripts` there and invoke the CLI from that installation, not from the
   candidate's `node_modules`. Check `vstack --version` before using it to verify a patch.

This skill only installs the CLI. Global skill installation does not wire project hooks,
Pi extensions or an MCP server.
