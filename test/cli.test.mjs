import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { rewriteConfiguredVariables } from "../dist/bump.js";
import { suggestAtom } from "../dist/overlay.js";
import {
  comparePortageVersions,
  majorVersion,
  normalizePortageVersion,
} from "../dist/version.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, "..", "dist", "cli.js");

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(result.stderr || result.error?.message || "git failed");
  }
  return result.stdout.trim();
}

function write(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function createOverlay({ patched = false, version = "1.0.0", ebuild } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ebump-test-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.invalid");

  write(path.join(root, "profiles", "repo_name"), "test-overlay\n");
  const pkg = path.join(root, "app-misc", "demo");
  let ebuildContent =
    ebuild ??
    `EAPI=8
DESCRIPTION="demo"
SLOT="0"
MY_PV=${version}
SRC_URI="https://example.invalid/demo-\${MY_PV}.tar.gz"
`;
  if (patched) {
    ebuildContent += `PATCHES=( "\${FILESDIR}/fix-build-${version}.patch" )\n`;
  }
  write(
    path.join(pkg, `demo-${version}.ebuild`),
    ebuildContent,
  );
  write(path.join(pkg, "Manifest"), `DIST demo-${version}.tar.gz 0 BLAKE2B x SHA512 y\n`);
  if (patched) {
    write(path.join(pkg, "files", `fix-build-${version}.patch`), "--- a\n+++ b\n");
  }

  const stub = path.join(root, "pkgdev-stub");
  write(
    stub,
    `#!/bin/sh
if [ "$1" = "manifest" ]; then
  printf 'DIST demo-1.0.1.tar.gz 0 BLAKE2B x SHA512 y\\n' > "$PWD/$2/Manifest"
  exit 0
fi
exit 1
`,
  );
  chmodSync(stub, 0o755);
  const nvchecker = path.join(root, "nvchecker-stub");
  write(
    nvchecker,
    `#!/bin/sh
printf '%s\\n' "$@" > "$(dirname "$0")/nvchecker-args"
config=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --file) config="$2"; shift 2 ;;
    *) shift ;;
  esac
done
newver=$(sed -n 's/^newver = "\\(.*\\)"$/\\1/p' "$config" | head -n 1)
printf '{"version":2,"data":{"app-misc/demo":{"version":"1.0.1"}}}\\n' > "$newver"
`,
  );
  chmodSync(nvchecker, 0o755);
  git(root, "add", ".");
  git(root, "commit", "-qm", "seed");
  return { root, stub };
}

function runCli(root, config, versions, args = []) {
  const versionArgs = versions ? ["--versions", versions] : [];
  return spawnSync(
    process.execPath,
    [
      cli,
      "--overlay",
      root,
      ...versionArgs,
      "--no-pkgcheck",
      "--no-signoff",
      "--commit-tool",
      "git",
      ...args,
      config,
    ],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        EBUMP_PKGDEV: path.join(root, "pkgdev-stub"),
        EBUMP_NVCHECKER: path.join(root, "nvchecker-stub"),
      },
    },
  );
}

test("bumps a mechanical package and commits it", (t) => {
  const { root } = createOverlay();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const config = path.join(root, "nvchecker.toml");
  const versions = path.join(root, "newver.json");
  write(
    config,
    `[__config__]
oldver = "oldver.json"
newver = "newver.json"

["app-misc/demo"]
source = "github"
github = "example/demo"
autobump = true
`,
  );
  write(versions, JSON.stringify({ "app-misc/demo": "1.0.1" }));

  const result = runCli(root, config, versions);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(path.join(root, "app-misc", "demo", "demo-1.0.1.ebuild")), true);
  assert.equal(existsSync(path.join(root, "app-misc", "demo", "demo-1.0.0.ebuild")), false);
  assert.match(
    readFileSync(path.join(root, "app-misc", "demo", "demo-1.0.1.ebuild"), "utf8"),
    /MY_PV=1\.0\.1/,
  );
  assert.equal(git(root, "status", "--porcelain", "--", "app-misc/demo"), "");
  assert.match(git(root, "log", "-1", "--pretty=%s"), /app-misc\/demo: add 1\.0\.1, drop 1\.0\.0/);
});

test("reports a patched package and does not create a commit", (t) => {
  const { root } = createOverlay({ patched: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const config = path.join(root, "nvchecker.toml");
  const versions = path.join(root, "newver.json");
  write(
    config,
    `["app-misc/demo"]
source = "github"
github = "example/demo"
autobump = true
`,
  );
  write(versions, JSON.stringify({ "app-misc/demo": "1.0.1" }));
  const before = git(root, "rev-parse", "HEAD");

  const result = runCli(root, config, versions);
  assert.equal(result.status, 1);
  assert.equal(existsSync(path.join(root, "app-misc", "demo", "demo-1.0.1.ebuild")), false);
  assert.equal(git(root, "rev-parse", "HEAD"), before);
  assert.equal(git(root, "status", "--porcelain", "--", "app-misc/demo"), "");
});

test("reports a package missing from the overlay", (t) => {
  const { root } = createOverlay();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const config = path.join(root, "nvchecker.toml");
  const versions = path.join(root, "newver.json");
  write(
    config,
    `["app-misc/missing"]
source = "github"
github = "example/missing"
`,
  );
  write(versions, JSON.stringify({ "app-misc/missing": "2.0.0" }));

  const result = runCli(root, config, versions);
  assert.equal(result.status, 1);
  assert.equal(git(root, "status", "--porcelain", "--", "app-misc/demo"), "");
});

test("suggests a close directory name for a mistyped atom", (t) => {
  const { root } = createOverlay();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.equal(suggestAtom(root, "app-misc/dem"), "app-misc/demo");
  assert.equal(suggestAtom(root, "app-misc/unrelated"), undefined);
});

test("keeps the requested number of versions", (t) => {
  const { root } = createOverlay({ version: "1.0.2" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, "app-misc", "demo");
  write(path.join(pkg, "demo-1.0.0.ebuild"), "EAPI=8\n");
  write(path.join(pkg, "demo-1.0.1.ebuild"), "EAPI=8\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "seed versions");

  const config = path.join(root, "nvchecker.toml");
  const versions = path.join(root, "newver.json");
  write(
    config,
    `["app-misc/demo"]
source = "github"
github = "example/demo"
autobump = 2
`,
  );
  write(versions, JSON.stringify({ "app-misc/demo": "1.0.3" }));

  const result = runCli(root, config, versions);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(path.join(pkg, "demo-1.0.0.ebuild")), false);
  assert.equal(existsSync(path.join(pkg, "demo-1.0.1.ebuild")), false);
  assert.equal(existsSync(path.join(pkg, "demo-1.0.2.ebuild")), true);
  assert.equal(existsSync(path.join(pkg, "demo-1.0.3.ebuild")), true);
});

test("rewrites a configured variable from a fetched document", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response('{"commitSha":"0123456789abcdef0123456789abcdef01234567"}', {
      status: 200,
    });
  try {
    const result = await rewriteConfiguredVariables(
      "EAPI=8\nMY_COMMIT=old\n",
      {
        autobump_my_commit_regex: '"commitSha":"([0-9a-f]{40})"',
        autobump_my_commit_url: "http://example.invalid/latest",
      },
      "1.0.1",
    );
    assert.equal(result.manual, undefined);
    assert.match(result.content, /MY_COMMIT=0123456789abcdef0123456789abcdef01234567/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("discovers versions by running nvchecker with a temporary config", (t) => {
  const { root } = createOverlay();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const config = path.join(root, "nvchecker.toml");
  write(
    config,
    `[__config__]
oldver = "oldver.json"
newver = "newver.json"

["app-misc/demo"]
source = "github"
github = "example/demo"
autobump = true
`,
  );

  const result = runCli(root, config, null);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(path.join(root, "app-misc", "demo", "demo-1.0.1.ebuild")), true);
  assert.equal(existsSync(path.join(root, "newver.json")), false);
});

test("passes the configured keyfile to nvchecker", (t) => {
  const { root } = createOverlay();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const config = path.join(root, "nvchecker.toml");
  const keyfile = path.join(root, "key.toml");
  write(keyfile, `[keys]\ngithub = "test-token"\n`);
  write(
    config,
    `[__config__]
keyfile = "key.toml"

["app-misc/demo"]
source = "github"
github = "example/demo"
autobump = true
`,
  );

  const result = runCli(root, config, null, ["--dry-run"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const args = readFileSync(path.join(root, "nvchecker-args"), "utf8")
    .split("\n")
    .filter(Boolean);
  const keyfileIndex = args.indexOf("--keyfile");
  assert.notEqual(keyfileIndex, -1, args.join(" "));
  assert.equal(args[keyfileIndex + 1], keyfile);
});

test("strips a leading v before comparing versions and checking majors", () => {
  assert.equal(normalizePortageVersion("v9.2.1409"), "9.2.1409");
  assert.equal(normalizePortageVersion("V0.1.4956"), "0.1.4956");
  assert.equal(normalizePortageVersion("9.2.1409"), "9.2.1409");
  assert.equal(
    comparePortageVersions("app-editors", "vim", "v9.2.1409", "9.2.1342"),
    1,
  );
  assert.equal(majorVersion("v0.1.4956"), "0");
  assert.equal(majorVersion("0.1.4936"), "0");
});

test("bumps a v-prefixed nvchecker version instead of skipping it", (t) => {
  const { root } = createOverlay({ version: "0.1.4936" });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const config = path.join(root, "nvchecker.toml");
  const versions = path.join(root, "newver.json");
  write(
    config,
    `["app-misc/demo"]
source = "github"
github = "example/demo"
autobump = true
`,
  );
  write(versions, JSON.stringify({ "app-misc/demo": "v0.1.4956" }));

  const result = runCli(root, config, versions);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(
    existsSync(path.join(root, "app-misc", "demo", "demo-0.1.4956.ebuild")),
    true,
  );
  assert.equal(
    existsSync(path.join(root, "app-misc", "demo", "demo-0.1.4936.ebuild")),
    false,
  );
});

test("ignores a 9999 live ebuild when finding the current version", (t) => {
  const { root } = createOverlay({ version: "9.2.1342" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, "app-misc", "demo");
  write(path.join(pkg, "demo-9999.ebuild"), "EAPI=8\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "add live ebuild");

  const config = path.join(root, "nvchecker.toml");
  const versions = path.join(root, "newver.json");
  write(
    config,
    `["app-misc/demo"]
source = "github"
github = "example/demo"
autobump = true
`,
  );
  write(versions, JSON.stringify({ "app-misc/demo": "v9.2.1409" }));

  const result = runCli(root, config, versions);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(path.join(pkg, "demo-9.2.1409.ebuild")), true);
  assert.equal(existsSync(path.join(pkg, "demo-9.2.1342.ebuild")), false);
  assert.equal(existsSync(path.join(pkg, "demo-9999.ebuild")), true);
});

test("does not block on patch files the current ebuild does not apply", (t) => {
  const { root } = createOverlay({ version: "0.17.0" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, "app-misc", "demo");
  write(path.join(pkg, "files", "demo-0.15.1-old.patch"), "--- a\n+++ b\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "add unused patch");

  const config = path.join(root, "nvchecker.toml");
  const versions = path.join(root, "newver.json");
  write(
    config,
    `["app-misc/demo"]
source = "github"
github = "example/demo"
autobump = true
`,
  );
  write(versions, JSON.stringify({ "app-misc/demo": "0.17.1" }));

  const result = runCli(root, config, versions);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(path.join(pkg, "demo-0.17.1.ebuild")), true);
});

test("names an existing target ebuild instead of only saying already at target", (t) => {
  const { root } = createOverlay({ version: "0.1.4960" });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const config = path.join(root, "nvchecker.toml");
  const versions = path.join(root, "newver.json");
  write(
    config,
    `["app-misc/demo"]
source = "github"
github = "example/demo"
autobump = 2
`,
  );
  write(versions, JSON.stringify({ "app-misc/demo": "v0.1.4960" }));

  const result = runCli(root, config, versions);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(path.join(root, "app-misc", "demo", "demo-0.1.4960.ebuild")), true);
});

function addVimGroup(root, versions) {
  for (const [atom, version] of Object.entries(versions)) {
    const pkg = path.join(root, atom);
    const pn = atom.split("/")[1];
    let ebuild = `EAPI=8
DESCRIPTION="${pn}"
SLOT="0"
SRC_URI="https://example.invalid/${pn}-\${PV}.tar.gz"
`;
    if (atom === "app-editors/vim-core") {
      ebuild += `PATCHES+=( "\${FILESDIR}/vim-core-0.9.0-unbundle.patch" )\n`;
      write(path.join(pkg, "files", "vim-core-0.9.0-unbundle.patch"), "--- a\n+++ b\n");
    }
    write(path.join(pkg, `${pn}-${version}.ebuild`), ebuild);
    write(path.join(pkg, "Manifest"), `DIST ${pn}-${version}.tar.gz 0 BLAKE2B x SHA512 y\n`);
  }
}

test("bumps the vim group and commits all members together", (t) => {
  const { root } = createOverlay();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  addVimGroup(root, {
    "app-editors/vim": "1.0.0",
    "app-editors/vim-core": "1.0.0",
    "app-editors/gvim": "1.0.0",
  });
  git(root, "add", ".");
  git(root, "commit", "-qm", "add vim group");

  const config = path.join(root, "nvchecker.toml");
  const versions = path.join(root, "newver.json");
  write(
    config,
    `["app-editors/vim"]
source = "github"
github = "vim/vim"
autobump = "all"
`,
  );
  write(versions, JSON.stringify({ "app-editors/vim": "1.0.1" }));

  const result = runCli(root, config, versions);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(path.join(root, "app-editors/vim/vim-1.0.1.ebuild")), true);
  assert.equal(
    existsSync(path.join(root, "app-editors/vim-core/vim-core-1.0.1.ebuild")),
    true,
  );
  assert.equal(existsSync(path.join(root, "app-editors/gvim/gvim-1.0.1.ebuild")), true);
  const changed = git(root, "show", "--pretty=", "--name-only", "HEAD");
  assert.match(changed, /app-editors\/vim\/vim-1\.0\.1\.ebuild/);
  assert.match(changed, /app-editors\/vim-core\/vim-core-1\.0\.1\.ebuild/);
  assert.match(changed, /app-editors\/gvim\/gvim-1\.0\.1\.ebuild/);
});

test("updates lagging vim group members when vim is already at the target", (t) => {
  const { root } = createOverlay();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  addVimGroup(root, {
    "app-editors/vim": "1.0.0",
    "app-editors/vim-core": "1.0.0",
    "app-editors/gvim": "1.0.0",
  });
  write(
    path.join(root, "app-editors/vim/vim-1.0.1.ebuild"),
    "EAPI=8\nDESCRIPTION=\"vim\"\nSLOT=\"0\"\n",
  );
  git(root, "add", ".");
  git(root, "commit", "-qm", "add vim group with vim already bumped");

  const config = path.join(root, "nvchecker.toml");
  const versions = path.join(root, "newver.json");
  write(
    config,
    `["app-editors/vim"]
source = "github"
github = "vim/vim"
autobump = "all"
`,
  );
  write(versions, JSON.stringify({ "app-editors/vim": "1.0.1" }));

  const result = runCli(root, config, versions, ["--no-commit"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(
    existsSync(path.join(root, "app-editors/vim-core/vim-core-1.0.1.ebuild")),
    true,
  );
  assert.equal(existsSync(path.join(root, "app-editors/gvim/gvim-1.0.1.ebuild")), true);
});
