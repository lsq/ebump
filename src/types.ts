export type TomlValue =
  | string
  | number
  | boolean
  | TomlValue[]
  | { [key: string]: TomlValue };

export type PackageEntry = { [key: string]: TomlValue };

export interface NvcheckerConfig {
  __config__?: { [key: string]: TomlValue };
  [packageAtom: string]: TomlValue | { [key: string]: TomlValue } | undefined;
}

export type CommitTool = "auto" | "pkgdev" | "git";

export interface CliOptions {
  config: string;
  overlay: string;
  versionsJson?: string;
  keyfile?: string;
  dryRun: boolean;
  commit: boolean;
  commitTool: CommitTool;
  signoff: boolean;
  gpgSign: boolean;
  pkgcheck: boolean;
  pkgcheckNet: boolean;
  emerge: boolean;
  allowMajor: boolean;
  allowPatches: boolean;
  allowLiterals: boolean;
  distdir?: string;
  keepOld?: "replaced" | "all" | number;
  only: string[];
  limit?: number;
  verbose: boolean;
}

export interface PackageConfig {
  atom: string;
  entry: PackageEntry;
}

export interface EbuildInfo {
  version: string;
  path: string;
}

export interface Versions {
  [atom: string]: string;
}

export type OutcomeKind =
  | "committed"
  | "updated"
  | "planned"
  | "skipped"
  | "manual"
  | "error";

export interface Outcome {
  atom: string;
  kind: OutcomeKind;
  current?: string;
  target?: string;
  dropped?: string[];
  message: string;
  commit?: string;
}

export interface CommandResult {
  status: number;
  stdout: string;
  stderr: string;
  signal: NodeJS.Signals | null;
  error?: string;
}
