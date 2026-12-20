/**
 * The repo and HEAD of a working directory, read from .git files directly:
 * a hook must not start a git process.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** The nearest directory at or above cwd that holds .git (a directory, or a worktree's .git file). */
export function findRepo(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  let dir = resolve(cwd);
  for (let i = 0; i < 40; i++) {
    if (existsSync(join(dir, ".git"))) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
  return undefined;
}

function gitDirs(repo: string): { gitDir: string; commonDir: string } | undefined {
  const dotGit = join(repo, ".git");
  let gitDir = dotGit;
  if (statSync(dotGit).isFile()) {
    const m = readFileSync(dotGit, "utf-8").match(/^gitdir:\s*(.+)$/m);
    if (!m) return undefined;
    gitDir = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(repo, m[1].trim());
  }
  let commonDir = gitDir;
  const common = join(gitDir, "commondir");
  if (existsSync(common)) commonDir = resolve(gitDir, readFileSync(common, "utf-8").trim());
  return { gitDir, commonDir };
}

function packedRef(dir: string, ref: string): string | undefined {
  const packed = join(dir, "packed-refs");
  if (!existsSync(packed)) return undefined;
  for (const line of readFileSync(packed, "utf-8").split("\n")) {
    const [sha, name] = line.trim().split(/\s+/);
    if (name === ref && /^[0-9a-f]{40}$/.test(sha)) return sha;
  }
  return undefined;
}

/** HEAD's commit sha, or undefined when it cannot be read cheaply. */
export function readHead(repo: string | undefined): string | undefined {
  if (!repo) return undefined;
  try {
    const dirs = gitDirs(repo);
    if (!dirs) return undefined;
    const head = readFileSync(join(dirs.gitDir, "HEAD"), "utf-8").trim();
    if (/^[0-9a-f]{40}$/.test(head)) return head;
    const ref = head.match(/^ref:\s*(\S+)$/)?.[1];
    if (!ref) return undefined;
    for (const dir of [dirs.gitDir, dirs.commonDir]) {
      const loose = join(dir, ref);
      if (existsSync(loose)) {
        const sha = readFileSync(loose, "utf-8").trim();
        if (/^[0-9a-f]{40}$/.test(sha)) return sha;
      }
    }
    return packedRef(dirs.commonDir, ref) ?? packedRef(dirs.gitDir, ref);
  } catch {
    return undefined;
  }
}
