/**
 * worktree.ts — Git worktree isolation for agents.
 *
 * Creates a temporary git worktree so the agent works on an isolated copy of the repo.
 * On completion, if no changes were made, the worktree is cleaned up.
 * If changes exist, a branch is created and returned in the result.
 */

import { execFile as execFileCb } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFileCb);

/**
 * Normalize an untrusted runtime identifier to one conservative component that
 * is safe for both temporary directory names and Git branch names.
 */
function sanitizeAgentId(agentId: string): string {
  if (typeof agentId !== "string" || agentId === "") return "unknown";

  const cleaned = agentId
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/[-_]{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");

  return cleaned.slice(0, 64).replace(/[-_]+$/g, "") || "unknown";
}

export interface WorktreeInfo {
  /** Absolute path to the worktree directory. */
  path: string;
  /** Branch name created for this worktree (if changes exist). */
  branch: string;
}

export interface CreateWorktreeOptions {
  /**
   * When `true`, throw a descriptive error instead of returning `undefined`
   * if the directory is not a git repo, has no commits yet, or `git worktree add`
   * fails. Prevents silent fallback to a shared working directory.
   */
  failClosed?: boolean;
}

export interface WorktreeCleanupResult {
  /** Whether changes were found, or conservatively assumed after an inspection failure. */
  hasChanges: boolean;
  /** Branch name if changes were committed. */
  branch?: string;
  /** Worktree path when cleanup could not safely remove it. */
  path?: string;
  /** Bounded diagnostic when manual recovery is required. */
  error?: string;
}

/**
 * Create a temporary git worktree for an agent (async, non-blocking).
 * Returns the worktree info, or `undefined` when `options.failClosed` is not
 * enabled and worktree creation fails. When `options.failClosed` is `true`,
 * throws a descriptive error instead of allowing silent fallback to a shared `cwd`.
 */
export async function createWorktree(
  cwd: string,
  agentId: string,
  options: CreateWorktreeOptions & { failClosed: true },
): Promise<WorktreeInfo>;
export async function createWorktree(
  cwd: string,
  agentId: string,
  options?: CreateWorktreeOptions,
): Promise<WorktreeInfo | undefined>;
export async function createWorktree(
  cwd: string,
  agentId: string,
  options?: CreateWorktreeOptions,
): Promise<WorktreeInfo | undefined> {
  const failClosed = options?.failClosed === true;

  // Verify we're in a git repo with at least one commit (HEAD must exist)
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], { cwd, timeout: 5000 });
    if (stdout.trim() !== "true") {
      throw new Error("Git reported that the path is outside a working tree.");
    }
  } catch (error) {
    if (failClosed) {
      throw new Error(
        `Cannot run with isolation: "worktree" — directory is not a git repository or Git could not verify it: ${formatCleanupError(error)}.`,
        { cause: error },
      );
    }
    return undefined;
  }

  try {
    await execFileAsync("git", ["rev-parse", "HEAD"], { cwd, timeout: 5000 });
  } catch {
    if (failClosed) {
      throw new Error(
        'Cannot run with isolation: "worktree" — git repository has no commits yet (HEAD missing). ' +
          'Commit at least once, or omit `isolation`.',
      );
    }
    return undefined;
  }

  const safeId = sanitizeAgentId(agentId);
  const branch = `pi-agent-${safeId}`;
  let worktreePath: string;
  try {
    worktreePath = await mkdtemp(join(tmpdir(), `pi-agent-${safeId}-`));
  } catch (error) {
    if (failClosed) {
      throw new Error(
        `Cannot run with isolation: "worktree" — temporary worktree directory could not be created: ${formatCleanupError(error)}.`,
        { cause: error },
      );
    }
    return undefined;
  }

  try {
    // Create detached worktree at HEAD. The directory already exists as an
    // atomically created empty temporary directory owned by this process, so
    // failure cleanup can never remove a pre-existing foreign directory.
    await execFileAsync("git", ["worktree", "add", "--detach", worktreePath, "HEAD"], {
      cwd,
      timeout: 30000,
    });
    return { path: worktreePath, branch };
  } catch (error) {
    let cleanupDetail = "";
    try {
      if (!(await removeWorktree(cwd, worktreePath))) {
        await rm(worktreePath, { recursive: true, force: true });
      }
    } catch (cleanupError) {
      cleanupDetail = ` Cleanup of ${worktreePath} failed: ${formatCleanupError(cleanupError)}.`;
    }
    if (failClosed) {
      throw new Error(
        `Cannot run with isolation: "worktree" — \`git worktree add\` failed: ${formatCleanupError(error)}.${cleanupDetail} Fix git worktree state or omit \`isolation\`.`,
        { cause: error },
      );
    }
    // If worktree creation fails and failClosed is off, return undefined
    return undefined;
  }
}

/**
 * Fail-closed wrapper around {@link createWorktree}: always returns a
 * {@link WorktreeInfo} or throws a descriptive error instead of silently
 * falling back to a shared `cwd`.
 */
export async function createWorktreeOrThrow(cwd: string, agentId: string): Promise<WorktreeInfo> {
  return createWorktree(cwd, agentId, { failClosed: true });
}

/**
 * Safely truncates a string to a maximum length without splitting surrogate pairs
 * or using O(N) array spread operations.
 */
function safeTruncate(str: string, maxLen: number): string {
  if (typeof str !== "string") return "";
  if (str.length <= maxLen) return str;
  let validLen = 0;
  for (let i = 0; i < maxLen; i++) {
    const code = str.charCodeAt(i);
    // High surrogate check
    if (code >= 0xD800 && code <= 0xDBFF) {
      if (i + 1 >= maxLen) break;
      validLen += 2;
      i++; // Skip low surrogate
    } else {
      validLen += 1;
    }
  }
  return str.slice(0, validLen);
}

function formatCleanupError(error: unknown): string {
  const value = error instanceof Error ? error.message : String(error);
  return safeTruncate(value.replace(/[\r\n\x00-\x1F]+/g, " ").trim(), 500) || "Unknown worktree cleanup error";
}

/**
 * Clean up a worktree after agent completion.
 * - If no changes: remove worktree entirely.
 * - If changes exist: create a branch, commit changes, return branch info.
 * - If inspection, staging, commit, branch creation, or removal fails: preserve
 *   the worktree and return its path for manual recovery.
 */
export async function cleanupWorktree(
  cwd: string,
  worktree: WorktreeInfo,
  agentDescription: string,
): Promise<WorktreeCleanupResult> {
  if (!existsSync(worktree.path)) {
    return { hasChanges: false };
  }

  let status: string;
  try {
    const { stdout } = await execFileAsync("git", ["status", "--porcelain"], {
      cwd: worktree.path,
      timeout: 10000,
    });
    status = stdout.toString().trim();
  } catch (error) {
    // We could not prove the worktree is clean. Preserve it conservatively.
    return {
      hasChanges: true,
      path: worktree.path,
      error: `Unable to inspect worktree; preserved for recovery: ${formatCleanupError(error)}`,
    };
  }

  if (!status) {
    const removed = await removeWorktree(cwd, worktree.path);
    return removed
      ? { hasChanges: false }
      : {
          hasChanges: false,
          path: worktree.path,
          error: "Clean worktree could not be removed; path preserved for manual cleanup",
        };
  }

  try {
    // Changes exist — stage, commit, and create a branch without blocking the host event loop.
    await execFileAsync("git", ["add", "-A"], { cwd: worktree.path, timeout: 10000 });

    // Sanitize commit messages before they reach git logs or downstream tooling.
    const rawDesc = typeof agentDescription === "string" ? agentDescription : String(agentDescription);
    const safeDescStr = rawDesc
      .replace(/[\r\n\x00-\x1F]/g, " ")
      .replace(/["`$\\]/g, "")
      .replace(/\s+/g, " ")
      .trim();

    const safeDesc = safeTruncate(safeDescStr, 200);
    const commitMsg = `pi-agent: ${safeDesc}`;

    await execFileAsync("git", ["commit", "-m", commitMsg], {
      cwd: worktree.path,
      timeout: 10000,
    });

    // Keep a final defensive normalization for WorktreeInfo values supplied by
    // callers other than createWorktree().
    const rawBranchComponent = worktree.branch.replace(/^pi-agent-/, "");
    const safeBranchName = `pi-agent-${sanitizeAgentId(rawBranchComponent)}`;

    let branchName = safeBranchName;
    try {
      await execFileAsync("git", ["branch", "--", branchName], {
        cwd: worktree.path,
        timeout: 5000,
      });
    } catch {
      branchName = `${branchName}-${Date.now()}`;
      await execFileAsync("git", ["branch", "--", branchName], {
        cwd: worktree.path,
        timeout: 5000,
      });
    }
    worktree.branch = branchName;

    const removed = await removeWorktree(cwd, worktree.path);
    return removed
      ? { hasChanges: true, branch: branchName }
      : {
          hasChanges: true,
          branch: branchName,
          path: worktree.path,
          error: "Changes were committed, but the worktree could not be removed",
        };
  } catch (error) {
    // Never remove a dirty worktree after a staging/commit/branch failure. It is
    // the only remaining copy of the agent's changes and must stay recoverable.
    return {
      hasChanges: true,
      path: worktree.path,
      error: `Unable to commit worktree changes; preserved for recovery: ${formatCleanupError(error)}`,
    };
  }
}

/** Force-remove a worktree. Returns whether its directory is gone. */
async function removeWorktree(cwd: string, worktreePath: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["worktree", "remove", "--force", worktreePath], {
      cwd,
      timeout: 10000,
    });
  } catch {
    try {
      await execFileAsync("git", ["worktree", "prune"], { cwd, timeout: 5000 });
    } catch {
      /* ignore */
    }
  }
  return !existsSync(worktreePath);
}

/**
 * Prune any orphaned worktrees (crash recovery).
 */
export async function pruneWorktrees(cwd: string): Promise<void> {
  try {
    await execFileAsync("git", ["worktree", "prune"], { cwd, timeout: 5000 });
  } catch { /* ignore */ }
}
