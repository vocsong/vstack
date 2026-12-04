# Install vstack

Use Node.js 22+ and Git 2.31+. Install the playbooks in your harness, then install the CLI
separately outside the project. Review the package source before trusting it.

**The vstack CLI is not yet published to npm.** The npm commands below are for an approved
release after publication. To try the CLI today, use `node bin/vstack.mjs --help` from a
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
or MCP server. Project onboarding will wire those separately; Pi does not load the builder-wake
source under `skills/vfeature/pi/` as an extension from this package.

## CLI pin and CI

Follow the [vstack-install skill](../skills/vstack-install/SKILL.md). The global npm install form
is `npm install -g vstack@<version>`. Before installing, compare
`npm view vstack@<version> dist.integrity` with the trusted lockfile or release pin. Verify the
downloaded tarball against that pin and install those exact bytes. Check `vstack --version` to
confirm the harness is using that installation.

CI uses the same exact version and integrity from protected tooling configuration. Use the same
verified tarball or a trusted lockfile and `npm ci` outside the candidate checkout. Do not put
an engine copy in the project.
