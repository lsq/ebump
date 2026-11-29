import path from "node:path";
import type { CliOptions, CommitTool } from "./types.js";

const VALUE_OPTIONS = new Set([
  "--config",
  "--overlay",
  "--versions",
  "--keyfile",
  "--commit-tool",
  "--distdir",
  "--keep-old",
  "--only",
  "--limit",
]);

export function usage(): string {
  return `Usage: autobump-ts [options] <nvchecker.toml>

Bump packages listed in an nvchecker config against a local overlay.
Successful mechanical bumps are committed by default.

Options:
  --overlay DIR          overlay root (default: current directory)
  --versions FILE        use an existing nvchecker newver JSON instead of running nvchecker
  --keyfile FILE         nvchecker keyfile
  --dry-run              validate and print intended changes without writing
  --no-commit            keep successful changes in the worktree, do not commit
  --commit-tool TOOL     auto, pkgdev, or git (default: auto)
  --no-signoff           do not add Signed-off-by
  --gpg-sign             sign commits
  --no-pkgcheck          skip pkgcheck scan after Manifest generation
  --no-net               do not pass --net to pkgcheck
  --emerge               run emerge for the new version before committing
  --allow-major          allow a major version jump
  --allow-patches        allow packages carrying files/*.patch
  --allow-literals       allow literal old-version strings left in the ebuild
  --distdir DIR          distdir for pkgdev manifest
  --keep-old VALUE       replaced, all, or a number of versions to keep
  --only ATOM[,ATOM]     process only these package atoms
  --limit N              process at most N packages
  --verbose              print command output
  -h, --help             show this help

Config keys:
  autobump = false       skip this package
  autobump = true        add NEW and drop the version it replaces
  autobump = N           keep the N newest versions, including NEW
  autobump = "all"       keep every old version
  autobump_<VAR>_regex   rewrite an ebuild variable from a fetched document
  autobump_<VAR>_url     document for the regex (falls back to "url")
`;
}

export function parseArgs(argv: string[]): CliOptions {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const positionals: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(usage());
      process.exit(0);
    }
    if (arg === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (arg.startsWith("--")) {
      if (VALUE_OPTIONS.has(arg)) {
        const value = argv[index + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new Error(`${arg} needs a value`);
        }
        values.set(arg, value);
        index += 1;
      } else {
        flags.add(arg);
      }
      continue;
    }
    positionals.push(arg);
  }

  const config = values.get("--config") ?? positionals[0];
  if (!config) {
    throw new Error("missing nvchecker config\n\n" + usage());
  }
  if (positionals.length > 1) {
    throw new Error(`unexpected argument: ${positionals[1]}`);
  }

  const commitTool = (values.get("--commit-tool") ?? "auto") as CommitTool;
  if (!["auto", "pkgdev", "git"].includes(commitTool)) {
    throw new Error(`invalid --commit-tool: ${commitTool}`);
  }

  const keepOldRaw = values.get("--keep-old");
  let keepOld: CliOptions["keepOld"];
  if (keepOldRaw !== undefined) {
    if (keepOldRaw === "replaced" || keepOldRaw === "all") {
      keepOld = keepOldRaw;
    } else if (/^[0-9]+$/.test(keepOldRaw)) {
      keepOld = Number(keepOldRaw);
    } else {
      throw new Error("--keep-old must be replaced, all, or a number");
    }
  }

  const limitRaw = values.get("--limit");
  if (limitRaw !== undefined && !/^[0-9]+$/.test(limitRaw)) {
    throw new Error("--limit must be a number");
  }

  const only = (values.get("--only") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  return {
    config: path.resolve(config),
    overlay: path.resolve(values.get("--overlay") ?? process.cwd()),
    ...(values.get("--versions")
      ? { versionsJson: path.resolve(values.get("--versions")!) }
      : {}),
    ...(values.get("--keyfile")
      ? { keyfile: path.resolve(values.get("--keyfile")!) }
      : {}),
    dryRun: flags.has("--dry-run"),
    commit: !flags.has("--no-commit"),
    commitTool,
    signoff: !flags.has("--no-signoff"),
    gpgSign: flags.has("--gpg-sign"),
    pkgcheck: !flags.has("--no-pkgcheck"),
    pkgcheckNet: !flags.has("--no-net"),
    emerge: flags.has("--emerge"),
    allowMajor: flags.has("--allow-major"),
    allowPatches: flags.has("--allow-patches"),
    allowLiterals: flags.has("--allow-literals"),
    ...(values.get("--distdir")
      ? { distdir: path.resolve(values.get("--distdir")!) }
      : {}),
    ...(keepOld !== undefined ? { keepOld } : {}),
    only,
    ...(limitRaw !== undefined ? { limit: Number(limitRaw) } : {}),
    verbose: flags.has("--verbose"),
  };
}

