import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { commandExists, commandName, run, runSync } from "./command.js";
import {
  findEbuilds,
  listFilesRecursive,
  packageDirectory,
  readEbuild,
  suggestAtom,
} from "./overlay.js";
import type {
  CliOptions,
  EbuildInfo,
  Outcome,
  PackageConfig,
  TomlValue,
} from "./types.js";
import {
  comparePortageVersions,
  isLiveVersion,
  isLiveOnly,
  majorVersion,
  normalizePortageVersion,
  sortPortageVersions,
} from "./version.js";

interface Snapshot {
  ebuilds: Map<string, string>;
  manifest: string | undefined;
}

interface BumpResult {
  outcome: Outcome;
  commit?: string;
}

function packageDir(overlay: string, atom: string): string {
  return packageDirectory(overlay, atom);
}

function relativePackageDir(overlay: string, atom: string): string {
  return path.relative(overlay, packageDir(overlay, atom));
}

export function snapshotPackage(overlay: string, atom: string): Snapshot {
  const dir = packageDir(overlay, atom);
  const ebuilds = new Map<string, string>();
  for (const name of readdirSync(dir)) {
    if (name.endsWith(".ebuild")) {
      ebuilds.set(name, readFileSync(path.join(dir, name), "utf8"));
    }
  }
  const manifestPath = path.join(dir, "Manifest");
  const manifest = existsSync(manifestPath)
    ? readFileSync(manifestPath, "utf8")
    : undefined;
  return { ebuilds, manifest };
}

export function restorePackage(overlay: string, atom: string, snapshot: Snapshot): void {
  const dir = packageDir(overlay, atom);
  try {
    for (const name of readdirSync(dir)) {
      if (name.endsWith(".ebuild") && !snapshot.ebuilds.has(name)) {
        rmSync(path.join(dir, name), { force: true });
      }
    }
    for (const [name, content] of snapshot.ebuilds) {
      const target = path.join(dir, name);
      if (!existsSync(target) || readFileSync(target, "utf8") !== content) {
        writeFileSync(target, content);
      }
    }
    const manifestPath = path.join(dir, "Manifest");
    if (snapshot.manifest === undefined) {
      rmSync(manifestPath, { force: true });
    } else if (
      !existsSync(manifestPath) ||
      readFileSync(manifestPath, "utf8") !== snapshot.manifest
    ) {
      writeFileSync(manifestPath, snapshot.manifest);
    }
  } catch (error) {
    console.error(`warning: rollback of ${atom} is incomplete: ${(error as Error).message}`);
  }
  runSync("git", ["reset", "--", relativePackageDir(overlay, atom)], {
    cwd: overlay,
  });
}

function packageWriteError(overlay: string, atom: string): string | undefined {
  const dir = packageDir(overlay, atom);
  try {
    accessSync(dir, fsConstants.W_OK);
  } catch {
    return `package directory is not writable: ${dir}`;
  }
  const manifest = path.join(dir, "Manifest");
  if (existsSync(manifest)) {
    try {
      accessSync(manifest, fsConstants.W_OK);
    } catch {
      return `Manifest is not writable: ${manifest}`;
    }
  }
  return undefined;
}

export function dirtyPackage(overlay: string, atom: string): string[] {
  const result = runSync(
    "git",
    ["status", "--porcelain", "--", relativePackageDir(overlay, atom)],
    { cwd: overlay },
  );
  if (result.status !== 0) return [];
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function stagedChanges(overlay: string): boolean {
  return runSync("git", ["diff", "--cached", "--quiet"], { cwd: overlay }).status !== 0;
}

function patchFiles(overlay: string, atom: string): string[] {
  const filesDir = path.join(packageDir(overlay, atom), "files");
  return listFilesRecursive(filesDir).filter((file) => file.endsWith(".patch"));
}

function appliedPatches(ebuild: string, patches: string[]): string[] {
  const code = ebuild
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  const match = /(?:^|\n)\s*PATCHES(?:\+)?=\s*(?:\(([\s\S]*?)\)|"([^"]*)"|'([^']*)')/m.exec(
    code,
  );
  if (!match) return [];
  const body = match[1] ?? match[2] ?? match[3] ?? "";
  if (!body.trim()) return [];
  if (/\*\.patch|\$\{FILESDIR\}|\$FILESDIR/.test(body)) return patches;
  return patches.filter((file) => body.includes(path.basename(file)));
}

function versionedFiles(overlay: string, atom: string, version: string): string[] {
  const filesDir = path.join(packageDir(overlay, atom), "files");
  return listFilesRecursive(filesDir).filter((file) => path.basename(file).includes(version));
}

function patchVersionTokens(file: string): string[] {
  return path.basename(file).match(/[0-9]+(?:\.[0-9]+)+/g) ?? [];
}

function patchNeedsReview(
  file: string,
  category: string,
  pn: string,
  current: string,
  target: string,
): boolean {
  const tokens = patchVersionTokens(file);
  if (tokens.length === 0) return false;
  return tokens.some(
    (token) =>
      token === current ||
      token === target ||
      comparePortageVersions(category, pn, token, current) > 0,
  );
}

function replaceVersionVariable(
  ebuild: string,
  variable: string,
  value: string,
): { content: string; changed: boolean } {
  const pattern = new RegExp(
    `^(\\s*${variable}\\s*=\\s*)(["']?)([^"'\\s#]+)(["']?)`,
    "m",
  );
  let changed = false;
  const content = ebuild.replace(pattern, (_match, prefix: string, quote: string) => {
    changed = true;
    return `${prefix}${quote}${value}${quote}`;
  });
  return { content, changed };
}

function compilePattern(pattern: string): RegExp {
  let flags = "";
  let source = pattern;
  while (source.startsWith("(?")) {
    const end = source.indexOf(")");
    if (end < 0) break;
    const modifiers = source.slice(2, end);
    if (!/^[msi]+$/.test(modifiers)) break;
    for (const modifier of modifiers) {
      if (!flags.includes(modifier)) flags += modifier;
    }
    source = source.slice(end + 1);
  }
  return new RegExp(source, flags);
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`fetch ${url} failed: HTTP ${response.status}`);
  }
  return response.text();
}

export async function rewriteConfiguredVariables(
  ebuild: string,
  entry: PackageConfig["entry"],
  version: string,
): Promise<{ content: string; manual?: string }> {
  const specs = Object.keys(entry)
    .filter((key) => key.startsWith("autobump_") && key.endsWith("_regex"))
    .map((key) => {
      const name = key.slice("autobump_".length, -"_regex".length);
      return { key, name, variable: name.toUpperCase() };
    })
    .sort((left, right) => left.key.localeCompare(right.key));
  if (specs.length === 0) return { content: ebuild };
  if (specs.length > 1) {
    return {
      content: ebuild,
      manual: `${specs.length} autobump rewrite specs; only one variable can be rewritten`,
    };
  }

  const spec = specs[0]!;
  const pattern = entry[spec.key];
  if (typeof pattern !== "string") {
    return { content: ebuild, manual: `${spec.key} is not a string` };
  }
  const configuredUrl = entry[`autobump_${spec.name}_url`];
  const fallbackUrl = entry.url;
  const urlValue =
    typeof configuredUrl === "string"
      ? configuredUrl
      : typeof fallbackUrl === "string"
        ? fallbackUrl
        : undefined;
  if (!urlValue) {
    return { content: ebuild, manual: `${spec.key} has no URL and the entry has no url` };
  }

  const expandedUrl = urlValue.replaceAll("${PV}", version);
  let document: string;
  try {
    document = await fetchText(expandedUrl);
  } catch (error) {
    return {
      content: ebuild,
      manual: `cannot fetch ${expandedUrl}: ${(error as Error).message}`,
    };
  }

  const expandedPattern = pattern.replaceAll("${PV}", version);
  const match = compilePattern(expandedPattern).exec(document);
  const value = match?.[1];
  if (!value) {
    return {
      content: ebuild,
      manual: `${spec.key} did not match ${expandedUrl}`,
    };
  }

  const replaced = replaceVersionVariable(ebuild, spec.variable, value);
  if (!replaced.changed) {
    return {
      content: ebuild,
      manual: `${spec.variable} assignment not found in the ebuild`,
    };
  }
  return { content: replaced.content };
}

function findLiteralRemainder(content: string, version: string): boolean {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![0-9A-Za-z_.])${escaped}(?![0-9A-Za-z_.])`).test(content);
}

function retentionVersions(
  config: PackageConfig,
  options: CliOptions,
  current: string,
  target: string,
  existing: string[],
): string[] {
  const configured = config.entry.autobump;
  const policy = options.keepOld ?? retentionFromConfig(configured);
  if (policy === "all") return [];
  if (policy === "replaced") return [current];

  const category = config.atom.split("/")[0]!;
  const pn = config.atom.split("/")[1]!;
  const stable = existing.filter((version) => !isLiveVersion(version));
  const sorted = sortPortageVersions(category, pn, [...stable, target]);
  return sorted.slice(0, Math.max(0, sorted.length - policy));
}

function retentionFromConfig(value: TomlValue | undefined): "replaced" | "all" | number {
  if (value === true || value === 0) return "replaced";
  if (value === "all") return "all";
  if (typeof value === "number" && value > 0) return value;
  return "all";
}

function validRetention(value: TomlValue | undefined): boolean {
  return (
    value === undefined ||
    value === true ||
    value === false ||
    value === "all" ||
    (typeof value === "number" && Number.isInteger(value) && value >= 0)
  );
}

function commitSubject(
  atom: string,
  target: string,
  dropped: string[],
): string {
  const drop = dropped.length > 0 ? `, drop ${dropped.join(", ")}` : "";
  return `${atom}: add ${target}${drop}`;
}

async function commitAtoms(
  overlay: string,
  atoms: string[],
  subject: string,
  options: CliOptions,
): Promise<string> {
  const dirs = atoms.map((atom) => relativePackageDir(overlay, atom));
  for (const pkgdir of dirs) {
    const add = await run("git", ["add", "-A", "--", pkgdir], { cwd: overlay });
    if (add.status !== 0) {
      throw new Error(`git add failed:\n${add.stderr || add.stdout}`);
    }
  }

  const staged = runSync("git", ["diff", "--cached", "--name-only"], { cwd: overlay });
  const files = staged.stdout.split("\n").filter(Boolean);
  if (files.some((file) => !dirs.some((dir) => file.startsWith(`${dir}/`)))) {
    throw new Error("staged changes include files outside the package directories");
  }

  let tool = options.commitTool;
  if (tool === "auto") {
    tool = commandExists(commandName("AUTOBUMP_TS_PKGDEV", "pkgdev")) ? "pkgdev" : "git";
  }

  let result;
  if (tool === "pkgdev") {
    const args = [
      "commit",
      "--scan",
      "false",
      "--message",
      subject,
      "--mangle",
      "false",
      options.gpgSign ? "--gpg-sign" : "--no-gpg-sign",
    ];
    args.push("--signoff", options.signoff ? "true" : "false");
    result = await run(commandName("AUTOBUMP_TS_PKGDEV", "pkgdev"), args, {
      cwd: overlay,
    });
  } else {
    const args = ["commit", "-m", subject];
    if (options.signoff) args.push("--signoff");
    if (options.gpgSign) args.push("-S");
    result = await run("git", args, { cwd: overlay });
  }

  if (result.status !== 0) {
    throw new Error(`${tool} commit failed:\n${result.stderr || result.stdout}`);
  }
  const hash = runSync("git", ["rev-parse", "--short", "HEAD"], { cwd: overlay });
  return hash.stdout.trim();
}

async function commitPackage(
  overlay: string,
  atom: string,
  target: string,
  dropped: string[],
  options: CliOptions,
): Promise<string> {
  return commitAtoms(overlay, [atom], commitSubject(atom, target, dropped), options);
}

async function validatePackage(
  overlay: string,
  atom: string,
  target: string,
  options: CliOptions,
): Promise<void> {
  const pkgdevArgs = [
    "manifest",
    atom,
    ...(options.distdir ? ["--distdir", options.distdir] : []),
  ];
  const manifest = await run(commandName("AUTOBUMP_TS_PKGDEV", "pkgdev"), pkgdevArgs, {
    cwd: overlay,
  });
  if (manifest.status !== 0) {
    throw new Error(`pkgdev manifest failed:\n${manifest.stderr || manifest.stdout}`);
  }

  if (options.pkgcheck) {
    const args = [
      "scan",
      ...(options.pkgcheckNet ? ["--net"] : []),
      `=${atom}-${target}`,
    ];
    const scan = await run(commandName("AUTOBUMP_TS_PKGCHECK", "pkgcheck"), args, {
      cwd: overlay,
    });
    if (scan.status !== 0) {
      throw new Error(`pkgcheck scan failed:\n${scan.stderr || scan.stdout}`);
    }
  }

  if (options.emerge) {
    const emerge = await run(
      commandName("AUTOBUMP_TS_EMERGE", "emerge"),
      [
        "--oneshot",
        "--backtrack=300",
        "--usepkg-exclude",
        atom,
        `=${atom}-${target}`,
      ],
      { cwd: overlay },
    );
    if (emerge.status !== 0) {
      throw new Error(`emerge failed:\n${emerge.stderr || emerge.stdout}`);
    }
  }
}

function existingVersions(overlay: string, atom: string): EbuildInfo[] {
  return findEbuilds(overlay, atom);
}

export async function bumpPackage(
  config: PackageConfig,
  target: string,
  options: CliOptions,
): Promise<BumpResult> {
  target = normalizePortageVersion(target);
  const { atom } = config;
  const overlay = options.overlay;
  const dir = packageDir(overlay, atom);
  if (!validRetention(config.entry.autobump)) {
    return {
      outcome: {
        atom,
        kind: "manual",
        target,
        message: `unsupported autobump value ${JSON.stringify(config.entry.autobump)}; use true, false, 0, a positive integer, or "all"`,
      },
    };
  }
  if (!existsSync(dir)) {
    const suggestion = suggestAtom(overlay, atom);
    return {
      outcome: {
        atom,
        kind: "manual",
        target,
        message: suggestion
          ? `package directory not found in the overlay; did you mean ${suggestion}?`
          : "package directory not found in the overlay",
      },
    };
  }
  const writeError = options.dryRun ? undefined : packageWriteError(overlay, atom);
  if (writeError) {
    return {
      outcome: {
        atom,
        kind: "manual",
        target,
        message: writeError,
      },
    };
  }

  const ebuilds = existingVersions(overlay, atom);
  if (ebuilds.length === 0) {
    return {
      outcome: {
        atom,
        kind: "manual",
        target,
        message: "no ebuild found",
      },
    };
  }

  const category = atom.split("/")[0]!;
  const pn = atom.split("/")[1]!;
  const versions = ebuilds.map((ebuild) => ebuild.version);
  if (isLiveOnly(versions)) {
    return {
      outcome: {
        atom,
        kind: "skipped",
        target,
        message: "package has only a 9999 live ebuild",
      },
    };
  }

  const stableVersions = versions.filter((version) => !isLiveVersion(version));
  if (stableVersions.length === 0) {
    return {
      outcome: {
        atom,
        kind: "skipped",
        target,
        message: "package has only a live ebuild",
      },
    };
  }
  const sorted = sortPortageVersions(category, pn, stableVersions);
  const current = sorted[sorted.length - 1]!;
  const comparison = comparePortageVersions(category, pn, target, current);
  if (comparison === 0) {
    const existingTarget = ebuilds.find((ebuild) => ebuild.version === target);
    const dirty = dirtyPackage(overlay, atom);
    const dirtyNote =
      dirty.length > 0
        ? `; package has uncommitted changes: ${dirty.join("; ")}`
        : "";
    return {
      outcome: {
        atom,
        kind: "skipped",
        current,
        target,
        message: existingTarget
          ? `${path.basename(existingTarget.path)} already exists${dirtyNote}`
          : `already at the target version${dirtyNote}`,
      },
    };
  }
  if (comparison < 0) {
    return {
      outcome: {
        atom,
        kind: "skipped",
        current,
        target,
        message: `overlay version ${current} is newer than the target`,
      },
    };
  }

  const currentEbuild = ebuilds.find((ebuild) => ebuild.version === current);
  if (!currentEbuild) {
    return {
      outcome: {
        atom,
        kind: "error",
        current,
        target,
        message: "cannot locate the newest ebuild",
      },
    };
  }

  if (!options.allowMajor && majorVersion(target) !== majorVersion(current)) {
    return {
      outcome: {
        atom,
        kind: "manual",
        current,
        target,
        message: `major version jump (first numeric component) ${current} -> ${target}; rerun with --allow-major after review`,
      },
    };
  }

  let content = readEbuild(currentEbuild.path);
  const patches = appliedPatches(content, patchFiles(overlay, atom));
  const reviewPatches = patches.filter((file) =>
    patchNeedsReview(file, category, pn, current, target),
  );
  if (!options.allowPatches && reviewPatches.length > 0) {
    return {
      outcome: {
        atom,
        kind: "manual",
        current,
        target,
        message: `package applies patch(es) tied to the current or target version: ${reviewPatches
          .map((file) => path.basename(file))
          .join(", ")}; rerun with --allow-patches after review`,
      },
    };
  }

  const dirty = dirtyPackage(overlay, atom);
  if (dirty.length > 0) {
    return {
      outcome: {
        atom,
        kind: "manual",
        current,
        target,
        message: `package has uncommitted changes: ${dirty.join("; ")}`,
      },
    };
  }
  if (stagedChanges(overlay)) {
    return {
      outcome: {
        atom,
        kind: "manual",
        current,
        target,
        message: "git index already has staged changes; commit or unstage them first",
      },
    };
  }

  const rewritten = await rewriteConfiguredVariables(content, config.entry, target);
  if (rewritten.manual) {
    return {
      outcome: {
        atom,
        kind: "manual",
        current,
        target,
        message: rewritten.manual,
      },
    };
  }
  content = rewritten.content;

  for (const variable of ["MY_PV", "MY_P", "MY_VER", "MY_VERSION"]) {
    const replaced = replaceVersionVariable(content, variable, target);
    if (replaced.changed) content = replaced.content;
  }

  const versioned = versionedFiles(overlay, atom, current);
  if (!options.allowPatches && versioned.length > 0) {
    return {
      outcome: {
        atom,
        kind: "manual",
        current,
        target,
        message: `files/ contains version-specific assets: ${versioned
          .map((file) => path.relative(overlay, file))
          .join(", ")}`,
      },
    };
  }

  if (!options.allowLiterals && findLiteralRemainder(content, current)) {
    return {
      outcome: {
        atom,
        kind: "manual",
        current,
        target,
        message: `ebuild still contains literal ${current}; verify it and rerun with --allow-literals`,
      },
    };
  }

  const newEbuildPath = path.join(dir, `${pn}-${target}.ebuild`);
  if (existsSync(newEbuildPath)) {
    return {
      outcome: {
        atom,
        kind: "manual",
        current,
        target,
        message: `${path.basename(newEbuildPath)} already exists`,
      },
    };
  }

  if (options.dryRun) {
    return {
      outcome: {
        atom,
        kind: "planned",
        current,
        target,
        message: `dry-run: would create ${path.basename(newEbuildPath)}`,
      },
    };
  }

  const snapshot = snapshotPackage(overlay, atom);
  const dropped = retentionVersions(config, options, current, target, versions);
  try {
    writeFileSync(newEbuildPath, content);
    for (const version of dropped) {
      if (version === target) continue;
      const ebuild = ebuilds.find((candidate) => candidate.version === version);
      if (ebuild) rmSync(ebuild.path, { force: true });
    }

    await validatePackage(overlay, atom, target, options);

    if (!options.commit) {
      return {
        outcome: {
          atom,
          kind: "updated",
          current,
          target,
        dropped,
          message: "updated in the worktree; commit disabled",
        },
      };
    }

    const commit = await commitPackage(overlay, atom, target, dropped, options);
    return {
      outcome: {
        atom,
        kind: "committed",
        current,
        target,
        dropped,
        message: `committed ${commit}`,
        commit,
      },
    };
  } catch (error) {
    restorePackage(overlay, atom, snapshot);
    return {
      outcome: {
        atom,
        kind: "error",
        current,
        target,
        message: (error as Error).message,
      },
    };
  }
}

export async function bumpGroup(
  primary: PackageConfig,
  target: string,
  members: PackageConfig[],
  options: CliOptions,
): Promise<Outcome[]> {
  target = normalizePortageVersion(target);
  const snapshots = new Map<string, Snapshot>();

  for (const member of members) {
    if (!existsSync(packageDir(options.overlay, member.atom))) {
      const suggestion = suggestAtom(options.overlay, member.atom);
      return [
        {
          atom: member.atom,
          kind: "manual",
          target,
          message: suggestion
            ? `group member ${member.atom} is not in the overlay; did you mean ${suggestion}?`
            : `group member ${member.atom} is not in the overlay`,
        },
      ];
    }
    const writeError = options.dryRun
      ? undefined
      : packageWriteError(options.overlay, member.atom);
    if (writeError) {
      return [
        {
          atom: member.atom,
          kind: "manual",
          target,
          message: writeError,
        },
      ];
    }
    const dirty = dirtyPackage(options.overlay, member.atom);
    if (dirty.length > 0) {
      return [
        {
          atom: member.atom,
          kind: "manual",
          target,
          message: `group member has uncommitted changes: ${dirty.join("; ")}`,
        },
      ];
    }
    snapshots.set(member.atom, snapshotPackage(options.overlay, member.atom));
  }

  const outcomes: Outcome[] = [];
  const prepared: Outcome[] = [];
  for (const member of members) {
    const result = await bumpPackage(member, target, { ...options, commit: false });
    outcomes.push(result.outcome);
    if (result.outcome.kind === "manual" || result.outcome.kind === "error") {
      for (const [atom, snapshot] of snapshots) {
        restorePackage(options.overlay, atom, snapshot);
      }
      for (const outcome of prepared) {
        outcome.kind = "manual";
        outcome.message = `rolled back: group stopped at ${member.atom}: ${result.outcome.message}`;
      }
      return outcomes;
    }
    if (result.outcome.kind === "updated") prepared.push(result.outcome);
  }

  if (options.dryRun || prepared.length === 0 || !options.commit) {
    return outcomes;
  }

  const dropped = [
    ...new Set(prepared.flatMap((outcome) => outcome.dropped ?? [])),
  ];
  const subject = commitSubject(primary.atom, target, dropped);
  try {
    const commit = await commitAtoms(
      options.overlay,
      prepared.map((outcome) => outcome.atom),
      subject,
      options,
    );
    for (const outcome of prepared) {
      outcome.kind = "committed";
      outcome.commit = commit;
      outcome.message = `committed ${commit}`;
    }
  } catch (error) {
    for (const [atom, snapshot] of snapshots) {
      restorePackage(options.overlay, atom, snapshot);
    }
    for (const outcome of prepared) {
      outcome.kind = "error";
      outcome.message = `group commit failed; rolled back: ${(error as Error).message}`;
    }
  }
  return outcomes;
}
