import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { runSync } from "./command.js";
import { loadConfig, packageConfigs } from "./config.js";
import { bumpGroup, bumpPackage } from "./bump.js";
import { groupMembers } from "./groups.js";
import { discoverVersions } from "./nvchecker.js";
import type { CliOptions, Outcome, PackageConfig } from "./types.js";

function printOutcome(outcome: Outcome): void {
  const label =
    outcome.kind === "committed"
      ? "OK"
      : outcome.kind === "updated"
        ? "UPDATED"
        : outcome.kind === "planned"
          ? "DRY-RUN"
          : outcome.kind === "skipped"
            ? "SKIP"
            : outcome.kind === "manual"
              ? "MANUAL"
              : "ERROR";
  const target = outcome.target ? ` -> ${outcome.target}` : "";
  console.log(`[${label}] ${outcome.atom}${target}: ${outcome.message}`);
}

function printSummary(outcomes: Outcome[]): void {
  const groups: Record<string, Outcome[]> = {
    committed: [],
    updated: [],
    planned: [],
    skipped: [],
    manual: [],
    error: [],
  };
  for (const outcome of outcomes) groups[outcome.kind]!.push(outcome);

  console.log("\n==== summary ====");
  for (const kind of ["committed", "updated", "planned", "skipped", "manual", "error"] as const) {
    const items = groups[kind]!;
    if (items.length === 0) continue;
    console.log(`${kind}: ${items.length}`);
    for (const outcome of items) printOutcome(outcome);
  }
}

export async function runAutobump(options: CliOptions): Promise<number> {
  if (!existsSync(options.config)) {
    throw new Error(`config not found: ${options.config}`);
  }
  if (!statSync(options.config).isFile()) {
    throw new Error(`config is not a file: ${options.config}`);
  }
  if (!existsSync(options.overlay) || !statSync(options.overlay).isDirectory()) {
    throw new Error(`overlay not found: ${options.overlay}`);
  }
  if (!existsSync(path.join(options.overlay, "profiles", "repo_name"))) {
    console.warn(
      `warning: ${options.overlay} has no profiles/repo_name; pkgdev/pkgcheck may not see it as an overlay`,
    );
  }
  if (options.commit) {
    const repo = runSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: options.overlay,
    });
    if (repo.status !== 0) {
      throw new Error(
        `${options.overlay} is not inside a Git worktree; use --no-commit or run from the overlay repository`,
      );
    }
  }

  const config = loadConfig(options.config);
  const packages: PackageConfig[] = packageConfigs(config, options.only);
  if (packages.length === 0) {
    console.log("no packages selected");
    return 0;
  }

  const versions = await discoverVersions(config, options.config, options);
  const outcomes: Outcome[] = [];

  const configByAtom = new Map(packages.map((pkg) => [pkg.atom, pkg]));
  const claimedBy = new Map<string, string>();
  for (const pkg of packages) {
    for (const member of groupMembers(pkg.atom, pkg.entry)) {
      claimedBy.set(member, pkg.atom);
    }
  }

  const primaries = packages.filter(
    (pkg) => claimedBy.get(pkg.atom) === undefined || claimedBy.get(pkg.atom) === pkg.atom,
  );
  const selected = options.limit ? primaries.slice(0, options.limit) : primaries;

  for (const pkg of selected) {
    const memberAtoms = [pkg.atom, ...groupMembers(pkg.atom, pkg.entry)];
    const memberConfigs = memberAtoms.map(
      (atom) => configByAtom.get(atom) ?? { atom, entry: {} },
    );
    const target =
      versions[pkg.atom] ??
      memberAtoms.map((atom) => versions[atom]).find((version) => version);
    if (!target) {
      const outcome: Outcome = {
        atom: pkg.atom,
        kind: "skipped",
        message: "no version reported by nvchecker",
      };
      outcomes.push(outcome);
      printOutcome(outcome);
      continue;
    }
    console.log(`\n==> ${pkg.atom} -> ${target}`);
    if (memberAtoms.length > 1) {
      console.log(`    group: ${memberAtoms.join(", ")}`);
    }
    try {
      if (memberAtoms.length > 1) {
        const groupOutcomes = await bumpGroup(pkg, target, memberConfigs, options);
        outcomes.push(...groupOutcomes);
        for (const outcome of groupOutcomes) printOutcome(outcome);
      } else {
        const result = await bumpPackage(pkg, target, options);
        outcomes.push(result.outcome);
        printOutcome(result.outcome);
      }
    } catch (error) {
      const outcome: Outcome = {
        atom: pkg.atom,
        kind: "error",
        target,
        message: (error as Error).stack ?? (error as Error).message,
      };
      outcomes.push(outcome);
      printOutcome(outcome);
    }
  }

  printSummary(outcomes);
  return outcomes.some(
    (outcome) => outcome.kind === "manual" || outcome.kind === "error",
  )
    ? 1
    : 0;
}
