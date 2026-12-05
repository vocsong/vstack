# Install vstack

Use Node.js 22+ and Git 2.31+. Install the playbooks in your harness, then install the CLI
separately outside the project. Review the package source before trusting it.

**The vstack CLI is not yet published to npm.** The npm commands below are for an approved
release after publication. To try the CLI today, use `node cli/vstack.mjs --help` from a
trusted checkout or run the [demo](../README.md#try-it-in-60-seconds).

## Claude Code

Add the repository as a marketplace and install the plugin at user scope:

```sh
claude plugin marketplace add vocsong/vstack
claude plugin install vstack@vstack --scope user
```

To use a trusted local checkout instead, pass its absolute path to `claude plugin marketplace add`
in place of `vocsong/vstack`. Start a new Claude Code session and open `/vstack:vstack-install`
for the CLI pin instructions.

## Pi

Install from Git at a reviewed tag or commit. Alternatively, after npm publication, install the
package at the exact approved npm version:

```sh
pi install "git:github.com/vocsong/vstack@<ref>"
# Or, once published:
pi install "npm:vstack@<version>"
```

For local testing, pass the absolute path of a trusted checkout to `pi install` instead. Pi installs
at user scope by default; add `-l` only when you want project-local settings. Open
`/skill:vstack-install` in Pi for the CLI pin instructions. Installing the Pi package does not
put the CLI on your PATH.

Both harness installs expose `skills/` only. They do not activate a global hook, Pi extension
or MCP server. Project onboarding (see the [onboarding guide](onboarding.md)) wires those
separately; Pi does not load the builder-wake source under `skills/vfeature/pi/` as an extension
from this package.

## CLI pin and CI

Get the exact approved version and SHA-512 integrity pin from a trusted tooling lockfile or
release record. Compare `npm view "vstack@<version>" dist.integrity` against that pin. Stop if
the lookup fails or the pin is missing or different. This checks metadata, not the tarball.

In a fresh scratch directory **outside the project**, replace `<version>` with the approved
version and run:

```sh
npm pack "vstack@<version>" --ignore-scripts
node -e "const {createHash}=require('node:crypto'); const {readFileSync}=require('node:fs'); console.log('sha512-'+createHash('sha512').update(readFileSync(process.argv[1])).digest('base64'))" "./vstack-<version>.tgz"
```

Only continue if both commands succeed and the printed integrity matches the trusted pin
exactly. Install that same verified tarball without fetching it again:

```sh
npm install -g --offline --ignore-scripts "./vstack-<version>.tgz"
vstack --version
```

Confirm the harness resolves this installation and prints the approved version, then remove
the scratch directory. See the [vstack-install skill](../skills/vstack-install/SKILL.md) for
more detail.

CI uses the same exact version and integrity from protected tooling configuration. Install the
verified tarball as above, or run `npm ci --ignore-scripts` in a trusted tooling directory with
the matching lockfile, outside the candidate checkout. Do not put an engine copy in the project.
