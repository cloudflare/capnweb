// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the MIT license found in the LICENSE.txt file or at:
//     https://opensource.org/license/mit

// Long-lived state shared across per-module transforms in one build. One instance per plugin.

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

import type { ValidationMode } from "../internal/core.js";

export type TransformContextOptions = {
  /** Path to the tsconfig.json that defines the TS Program. */
  tsconfig?: string;
  /** Optional include glob list layered on top of TS rootNames. */
  include?: string[];
  /** Optional exclude glob list layered on top of TS rootNames. */
  exclude?: string[];
  /** Working directory used to resolve relative paths. Defaults to `process.cwd()`. */
  cwd?: string;
  /** How a failed server-side check is handled: "throw" (default) raises a TypeError; "warn" logs and lets the value through. */
  serverValidation?: ValidationMode;
};

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

/**
 * Canonicalize symlinks via `realpathSync`, walking up to the nearest existing
 * ancestor when the path itself does not exist yet (e.g. a virtual id or glob
 * pattern under a symlinked directory such as macOS `/var` -> `/private/var`).
 */
export function tryRealpath(path: string): string {
  let resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    let tail: string[] = [];
    let cur = resolved;
    while (true) {
      let parent = dirname(cur);
      if (parent === cur) return resolved;
      tail.push(basename(cur));
      cur = parent;
      try {
        return join(realpathSync(cur), ...tail.reverse());
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
}

function hasGlob(pattern: string): boolean {
  return /[*?]/.test(pattern);
}

function escapeRegexChar(char: string): string {
  return /[.+^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
}

function globToRegExp(pattern: string): RegExp {
  let source = "^";
  for (let i = 0; i < pattern.length; ) {
    let char = pattern[i]!;
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 3;
        } else {
          source += ".*";
          i += 2;
        }
      } else {
        source += "[^/]*";
        i++;
      }
    } else if (char === "?") {
      source += "[^/]";
      i++;
    } else {
      source += escapeRegexChar(char);
      i++;
    }
  }
  return new RegExp(`${source}$`);
}

type CachedCwd = {
  rawCwd: string;
  realCwd: string;
  originalRawCwd?: string;
};

type NormalizedFilterFile = {
  abs: string;
  rel: string;
};

const cwdCache = new WeakMap<TransformContextOptions, CachedCwd>();

function isInsideOrEqual(parent: string, child: string): boolean {
  let rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function resolveCwdPair(options: TransformContextOptions): CachedCwd {
  let rawCwd = resolve(options.cwd ?? process.cwd());
  let cached = cwdCache.get(options);
  if (cached && cached.rawCwd === rawCwd) {
    return cached;
  }
  let entry: CachedCwd = { rawCwd, realCwd: tryRealpath(rawCwd) };
  cwdCache.set(options, entry);
  return entry;
}

/**
 * Rewrite only a symlinked `cwd` prefix of `absPath` to `realCwd`, leaving
 * symlinks *inside* the project intact so in-project links (e.g.
 * `src/shared -> ../../shared` or `node_modules/pkg -> ../packages/pkg`)
 * keep their project-relative paths for `include`/`exclude` matching.
 */
function canonicalizeCwdPrefix(
  absPath: string,
  rawCwd: string,
  realCwd: string,
  originalRawCwd?: string
): string {
  if (isInsideOrEqual(realCwd, absPath)) {
    return absPath;
  }
  if (rawCwd !== realCwd && isInsideOrEqual(rawCwd, absPath)) {
    return join(realCwd, relative(rawCwd, absPath));
  }
  if (
    originalRawCwd &&
    originalRawCwd !== realCwd &&
    originalRawCwd !== rawCwd &&
    isInsideOrEqual(originalRawCwd, absPath)
  ) {
    return join(realCwd, relative(originalRawCwd, absPath));
  }

  // `absPath` may still reach `realCwd` through a different symlinked prefix
  // (e.g. `cwd` is `/private/var/...` while the module id came via `/var/...`).
  // Walk ancestors so only the prefix resolving to `realCwd` is swapped.
  let cur = absPath;
  let tail: string[] = [];
  let fallbackRealpath: string | undefined;
  while (true) {
    try {
      let realCur = realpathSync(cur);
      if (fallbackRealpath === undefined) {
        fallbackRealpath = tail.length
          ? join(realCur, ...tail.slice().reverse())
          : realCur;
      }
      if (realCur === realCwd) {
        return tail.length ? join(realCwd, ...tail.reverse()) : realCwd;
      }
      // Once an ancestor is already canonical, no higher ancestor can be a
      // symlink resolving to `realCwd` (since `absPath` is not lexically
      // inside `realCwd`).
      if (realCur === cur) break;
    } catch {
      // Path segment does not exist yet (e.g. virtual id or glob suffix).
    }
    let parent = dirname(cur);
    if (parent === cur) break;
    tail.push(basename(cur));
    cur = parent;
  }

  return fallbackRealpath ?? absPath;
}

function matchesPattern(
  file: NormalizedFilterFile,
  cwdPair: CachedCwd,
  pattern: string
): boolean {
  let patternIsAbsolute = isAbsolute(pattern);
  let normalizedPattern = normalizePath(
    patternIsAbsolute
      ? canonicalizeCwdPrefix(
          resolve(pattern),
          cwdPair.rawCwd,
          cwdPair.realCwd,
          cwdPair.originalRawCwd
        )
      : pattern
  );
  let target = patternIsAbsolute ? file.abs : file.rel;

  if (!hasGlob(normalizedPattern)) {
    let bare = normalizedPattern.replace(/\/$/, "");
    return (
      target === bare ||
      target.startsWith(`${bare}/`) ||
      (!bare.includes("/") && basename(target) === bare)
    );
  }

  return globToRegExp(normalizedPattern).test(target);
}

export function fileMatchesTransformFilters(
  fileName: string,
  options: TransformContextOptions = {}
): boolean {
  let include = options.include;
  let exclude = options.exclude;
  if (!include?.length && !exclude?.length) {
    return true;
  }

  let cwdPair = resolveCwdPair(options);
  let clean = fileName.split("?", 1)[0]!.split("#", 1)[0]!;
  let canonical = canonicalizeCwdPrefix(
    resolve(cwdPair.rawCwd, clean),
    cwdPair.rawCwd,
    cwdPair.realCwd,
    cwdPair.originalRawCwd
  );
  let file: NormalizedFilterFile = {
    abs: normalizePath(canonical),
    rel: normalizePath(relative(cwdPair.realCwd, canonical)),
  };

  if (
    include?.length &&
    !include.some((p) => matchesPattern(file, cwdPair, p))
  ) {
    return false;
  }
  if (exclude?.some((p) => matchesPattern(file, cwdPair, p))) {
    return false;
  }
  return true;
}

export interface TransformContext {
  readonly options: TransformContextOptions;
  /** Absolute paths of every `.ts`/`.tsx` file the build should consider. */
  listSourceFiles(): Iterable<string>;
  /** The shared TypeScript checker. Lazily built on first call. */
  getChecker(): ts.TypeChecker;
  /** The shared TypeScript program. Same lifecycle as the checker. */
  getProgram(): ts.Program;
  /** Resolve a `ts.SourceFile` for the given absolute path, or undefined. */
  getSourceFile(id: string): ts.SourceFile | undefined;
  /** Drop the cached source file for `id` so the next access re-parses it. */
  invalidateFile(id: string): void;
  /** Release any retained resources. Called on `buildEnd`. */
  dispose(): void;
}

export function createTransformContext(
    options: TransformContextOptions = {}): TransformContext {
  let rawCwd = resolve(options.cwd ?? process.cwd());
  let cwd = tryRealpath(rawCwd);
  let publicOptions: TransformContextOptions = { ...options, cwd };
  cwdCache.set(publicOptions, { rawCwd: cwd, realCwd: cwd, originalRawCwd: rawCwd });
  let program: ts.Program | null = null;
  let checker: ts.TypeChecker | null = null;

  function ensureProgram(): ts.Program {
    if (program) return program;

    // An explicit path resolves directly; otherwise walk up from cwd. Either
    // way, a missing file yields the same actionable error below rather than a
    // lower-level read failure.
    let rawTsconfigPath = options.tsconfig
      ? resolve(cwd, options.tsconfig)
      : ts.findConfigFile(cwd, ts.sys.fileExists, "tsconfig.json");
    let tsconfigPath = rawTsconfigPath ? tryRealpath(rawTsconfigPath) : undefined;
    if (!tsconfigPath || !ts.sys.fileExists(tsconfigPath)) {
      throw new Error(
        `capnweb-validate: tsconfig not found ` +
        `(${tsconfigPath ?? `tsconfig.json, cwd=${cwd}`}). ` +
        `Pass \`tsconfig\` to capnwebValidate({...}) or run from a directory ` +
        `with a tsconfig.`,
      );
    }

    let parsed = readParsedConfig(tsconfigPath);
    let host = ts.createCompilerHost(parsed.options, /* setParentNodes */ true);
    program = ts.createProgram({
      rootNames: parsed.fileNames,
      options: parsed.options,
      host,
    });
    checker = program.getTypeChecker();
    return program;
  }

  function readParsedConfig(tsconfigPath: string): ts.ParsedCommandLine {
    let raw = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (raw.error) {
      throw new Error(
        `capnweb-validate: failed to read ${tsconfigPath}: ` +
        ts.flattenDiagnosticMessageText(raw.error.messageText, "\n"),
      );
    }
    let parsed = ts.parseJsonConfigFileContent(
      raw.config,
      ts.sys,
      resolve(tsconfigPath, ".."),
      /* existingOptions */ undefined,
      tsconfigPath,
    );
    return parsed;
  }

  function rebuildProgram(): void {
    // Any source change can affect resolved types elsewhere, so rebuild the
    // Program lazily on the next access.
    program = null;
    checker = null;
  }

  return {
    options: publicOptions,

    listSourceFiles(): Iterable<string> {
      let prog = ensureProgram();
      let files: string[] = [];
      for (let sf of prog.getSourceFiles()) {
        if (sf.isDeclarationFile) continue;
        if (sf.fileName.includes("/node_modules/")) continue;
        if (!fileMatchesTransformFilters(sf.fileName, publicOptions)) {
          continue;
        }
        files.push(sf.fileName);
      }
      return files;
    },

    getChecker(): ts.TypeChecker {
      ensureProgram();
      return checker!;
    },

    getProgram(): ts.Program {
      return ensureProgram();
    },

    getSourceFile(id: string): ts.SourceFile | undefined {
      let prog = ensureProgram();
      let lookup = (candidate: string): ts.SourceFile | undefined => {
        let normalized = normalizePath(candidate);
        let sf = prog.getSourceFile(normalized);
        if (sf) return sf;
        return candidate !== normalized ? prog.getSourceFile(candidate) : undefined;
      };

      let direct = prog.getSourceFile(id);
      if (direct) return direct;

      let normalizedId = normalizePath(id);
      if (normalizedId !== id) {
        let normalized = prog.getSourceFile(normalizedId);
        if (normalized) return normalized;
      }

      let rawAbs = resolve(rawCwd, id);
      let prefixCanonical = canonicalizeCwdPrefix(rawAbs, rawCwd, cwd);
      if (prefixCanonical !== id && prefixCanonical !== normalizedId) {
        let byPrefix = lookup(prefixCanonical);
        if (byPrefix) return byPrefix;
      }

      let real = tryRealpath(rawAbs);
      if (real !== prefixCanonical && real !== id && real !== normalizedId) {
        return lookup(real);
      }
      return undefined;
    },

    invalidateFile(_id: string): void {
      // Drop the whole Program: any file change can shift resolved types elsewhere, and
      // rebuild is a flat ~30-95ms (lib load/bind floor), so oldProgram reuse isn't worth the stale-type risk.
      rebuildProgram();
    },

    dispose(): void {
      program = null;
      checker = null;
    },
  };
}
