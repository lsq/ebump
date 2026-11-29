# ebump

`ebump` is a standalone command-line tool for mechanical nvchecker-driven
ebuild bumps in a local Gentoo overlay.

The tool reads an nvchecker config, maps each `category/package` entry to the
overlay, checks whether the next version is a safe version-only bump, regenerates
the `Manifest`, optionally runs `pkgcheck` and `emerge`, and commits each
successful package. It never pushes.

nvchecker results such as `v9.2.1409` are normalized to the Gentoo version
`9.2.1409` before comparison, ebuild naming, and commit text.

Live `9999` ebuilds are ignored when selecting the current release version, so a
package with `vim-9.2.1373.ebuild` and `vim-9999.ebuild` compares `9.2.1409`
against `9.2.1373`, not against `9999`.

## Requirements

- Node.js 20 or newer
- nvchecker
- portage-utils (`qatom` is used for Portage version ordering)
- pkgdev
- pkgcheck when `--no-pkgcheck` is not used
- The overlay must be registered with Portage so `pkgdev` and `pkgcheck` see it

## Install

From the overlay:

```bash
emerge --ask app-portage/ebump
```

From a checkout:

```bash
npm install
npm run build
node dist/cli.js --help
```

The installed command is `ebump`; the examples below use the checkout entry
point so they also work before installation.

## Release artifacts

Pushing a `vX.Y.Z` tag runs `.github/workflows/release.yml`, which builds and
attaches `ebump-X.Y.Z.tgz` to the GitHub release. The `app-portage/ebump`
ebuild fetches that asset, so upload or rebuild the same tarball when updating
the `Manifest`.

## Vendored dependency

`smol-toml` is generated into `vendor/smol-toml/` at build and pack time so the
installed CLI needs no `node_modules`. The directory is not committed:

```text
vendor/          # generated, gitignored
```

To update it:

```bash
npm ci
npm install --save-dev --save-exact smol-toml@X.Y.Z
npm run vendor
npm test
```

`npm run vendor` checks that the installed version matches `devDependencies`
and replaces `vendor/smol-toml/` with that package's `dist/`, `LICENSE`, and
`package.json`. `npm run build`, `npm test`, and `npm pack` regenerate it
automatically first. Rebuild the release tarball and regenerate the ebuild
`Manifest` afterwards.

## Usage

```bash
# Run nvchecker, then bump every package in nvchecker.toml
node dist/cli.js --overlay /path/to/overlay /path/to/nvchecker.toml

# Preview the decision without writing anything
node dist/cli.js --overlay /path/to/overlay --dry-run /path/to/nvchecker.toml

# Keep successful changes uncommitted for review
node dist/cli.js --overlay /path/to/overlay --no-commit /path/to/nvchecker.toml

# Reuse an existing nvchecker newver.json
node dist/cli.js --overlay /path/to/overlay \
  --versions /path/to/newver.json /path/to/nvchecker.toml

# Only one or two packages
node dist/cli.js --overlay /path/to/overlay \
  --only app-misc/demo,dev-libs/example /path/to/nvchecker.toml

# Use a writable distdir when /var/cache/distfiles is not writable
node dist/cli.js --overlay /path/to/overlay --distdir /tmp/distfiles \
  /path/to/nvchecker.toml
```

The default behavior commits each successful package with:

```text
category/package: add NEW
category/package: add NEW, drop OLD
```

Commits include only that package directory. The tool refuses to run when the
Git index already has staged changes, when the package directory is dirty, or
when another package's files would enter the commit.

## Config semantics

`autobump` controls retention:

```toml
["app-misc/demo"]
source = "github"
github = "example/demo"
autobump = true       # add NEW and drop the replaced version
# autobump = false    # skip this package
# autobump = 2        # keep the two newest versions, including NEW
# autobump = "all"    # keep every old version
```

A package without `autobump` is processed and all old versions are kept. This
is intentionally less destructive than the CI autobump, which treats the key as
an opt-in.

Packages that must share one upstream version can be grouped. The overlay's
`app-editors/vim`, `app-editors/vim-core`, and `app-editors/gvim` are grouped by
default, so detecting a new Vim release updates all three and commits them
together. A lagging member is still updated when the primary package is already
at the target version.

Other groups can be declared explicitly:

```toml
["category/primary"]
source = "github"
github = "example/project"
autobump_group = ["category/companion", "category/another-companion"]
```

Group preparation is atomic: if one member fails, every member's worktree
changes are rolled back and nothing is committed.

The tool also understands the variable rewrite keys used by the overlay:

```toml
["app-editors/example"]
source = "regex"
url = "https://example.invalid/latest.json"
autobump_my_commit_regex = '"commitSha":"([0-9a-f]{40})"'
```

The captured value replaces `MY_COMMIT` in the ebuild before the `Manifest` is
generated. `${PV}` in the URL and regex is replaced with the target version. If
the document cannot be fetched or the regex does not match, the package is
reported as manual and is not committed.

## Validation and rollback

For each package the tool:

1. Finds the newest ebuild in the overlay.
2. Skips an equal or older nvchecker result.
3. Rejects major jumps, packages whose current ebuild applies a patch named for
   the current or target version, version-specific `files/` assets, and literal
   old-version strings by default. Patch files that the current ebuild does not
   reference are ignored; older-version or unversioned patches are treated as
   carried-forward patches.
4. Copies the ebuild to the new version, rewrites `MY_PV`, `MY_P`, `MY_VER`,
   and `MY_VERSION` when they contain the old version, and applies configured
   regex rewrites.
5. Runs `pkgdev manifest` with the target package.
6. Runs `pkgcheck scan --net` unless disabled.
7. Optionally runs `emerge --oneshot` with `--emerge`.
8. Stages only the package directory and commits.

A normal run does not call `ebuild install` and does not install the package.
It only writes the ebuild, regenerates the `Manifest`, and runs `pkgcheck`.
Passing `--emerge` is the only way this tool installs anything.

Any command failure, manual-review condition, or commit failure restores the
package directory and leaves no committed change.

"Major jump" means the first numeric component changed, not any later number:
`0.1.4936 -> 0.1.4956` is allowed, while `0.1 -> 1.0` and `1.9 -> 2.0` require
`--allow-major`. The leading `v` is stripped before this check.

The safety checks can be relaxed deliberately:

```bash
--allow-major       # major version jumps
--allow-patches     # packages with patch or version-specific files
--allow-literals    # literal old-version strings that need manual review
```

`--emerge` is explicit because it modifies the local system. The default gate is
`Manifest` generation plus `pkgcheck`; the CI autobump additionally builds in a
container for every package.

## Output

Each package gets one of:

- `committed`: build checks passed and a commit was created
- `updated`: checks passed, but `--no-commit` was used
- `planned`: `--dry-run` found a mechanical bump
- `skipped`: already at the target version, live-only, or no nvchecker version
- `manual`: requires human review; nothing was committed
- `error`: a command failed; the package directory was restored

When an atom in `nvchecker.toml` does not match an overlay directory, the
`manual` message suggests the closest existing package name.

The process exits with `1` when any package is `manual` or `error`, so a CI job
or shell wrapper can stop on findings.

## Limitations

This is a local mechanical bump helper, not a replacement for the full
`autobump-rb` engine. It does not diff upstream dependency metadata, re-verify
patch contents, or infer new `USE` flags. Those conditions should remain
`manual` unless a human explicitly allows them. Real install validation is
available through `--emerge`, but the tool does not create a disposable
container or run the full `emerge-on-pr` matrix.
