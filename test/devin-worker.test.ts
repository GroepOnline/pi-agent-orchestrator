/**
 * devin-worker policy and command construction. The devin binary is mocked.
 */

import { execFileSync, spawn as spawnChild } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireLane,
  acquireTaskLock,
  assertLocalCliArgv,
  assertNoCloudRoute,
  assertPilotOpen,
  buildDevinArgv,
  buildPrBody,
  calendarDate,
  combineExitCodes,
  DEFAULT_PILOT_UNTIL_FLASH,
  DEFAULT_PILOT_UNTIL_SWE2,
  DEFAULT_TIMEOUT_MS,
  defaultExecFile,
  defaultSpawn,
  EXIT,
  HERDR_CORE_LANE_ROUTE,
  installSignalForwarding,
  isAllowlistedModelId,
  isSensitivePath,
  LOCAL_CLI_ROUTE,
  main,
  parseModelCatalog,
  porcelainPaths,
  redactSecrets,
  resolveExecutionRoute,
  resolveLaneWaitMs,
  resolveListedModel,
  resolveMaxLanes,
  resolvePilotUntil,
  resolveTimeoutMs,
  routeLogLine,
  runWithLanes,
  runWorker,
  taskPaths,
} from "../scripts/devin-worker.mjs";

// Models `git branch --show-current` inside a managed worktree: the session left the
// task branch checked out (worktree dir name is the branch minus "devin/").
function managedHead(command: string, args: string[], options?: { cwd?: string }) {
  if (command !== "git" || args[0] !== "branch" || args[1] !== "--show-current") return null;
  const dir = basename(options?.cwd ?? "").replace(/^[0-9a-f]{64}-/, "");
  return { stdout: `devin/${dir}\n`, stderr: "" };
}

const CATALOG = JSON.stringify({
  families: [
    {
      family_uid: "swe-2",
      family_label: "SWE-2",
      aliases: ["swe"],
      variants: [
        { model_uid: "swe-2-medium", label: "SWE-2 Medium" },
        { model_uid: "swe-2-high", label: "SWE-2 High" },
        { model_uid: "swe-2-max", label: "SWE-2 Max" },
        { model_uid: "swe-2-flash-medium", label: "SWE-2 Flash Medium" },
        { model_uid: "swe-2-flash-high", label: "SWE-2 Flash High" },
        { model_uid: "swe-2-flash-max", label: "SWE-2 Flash Max" },
        { model_uid: "swe-2-high-lightning", label: "SWE-2 High Lightning" },
      ],
    },
    {
      family_uid: "swe-1-7",
      aliases: ["fast"],
      variants: [{ model_uid: "swe-1-7-lightning", label: "SWE-1.7 Lightning" }],
    },
    {
      family_uid: "claude",
      variants: [{ model_uid: "claude-opus-5", label: "Claude Opus 5" }],
    },
  ],
});

const COMMIT_SHA = "a".repeat(40);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDirs() {
  const root = await mkdtemp(join(tmpdir(), "devin-worker-"));
  roots.push(root);
  const repo = await realpath(await mkdir(join(root, "repo")).then(() => join(root, "repo")));
  const work = await realpath(await mkdir(join(root, "work")).then(() => join(root, "work")));
  return { root, repo, work };
}

function enabledEnv(work: string, extra: Record<string, string> = {}) {
  return {
    DEVIN_WORKER_ENABLED: "true",
    DEVIN_WORKER_WORK_DIR: work,
    DEVIN_WORKER_LANE_WAIT_MS: "0",
    DEVIN_PILOT_UNTIL_SWE2: DEFAULT_PILOT_UNTIL_SWE2,
    DEVIN_PILOT_UNTIL_FLASH: DEFAULT_PILOT_UNTIL_FLASH,
    ...extra,
  };
}

function taskArgs(repo: string, model = "swe-2-medium", task = "Fix the race") {
  return ["--issue", "CHEF-123", "--repo", repo, "--model", model, "--task", task];
}

describe("model allowlist", () => {
  const ids = parseModelCatalog(CATALOG);

  it("reads variant model_uid values and ignores family aliases", () => {
    expect(ids).toContain("swe-2-medium");
    expect(ids).toContain("swe-2-flash-max");
    expect(ids).not.toContain("swe");
    expect(ids).not.toContain("swe-2");
    expect(ids).not.toContain("fast");
  });

  it("allows swe-2 and swe-2-flash variants from the live list", () => {
    for (const id of ["swe-2-medium", "swe-2-high", "swe-2-max", "swe-2-flash-medium", "swe-2-flash-high", "swe-2-flash-max"]) {
      expect(isAllowlistedModelId(id)).toBe(true);
      expect(resolveListedModel(id, ids)).toBe(id);
    }
  });

  it("refuses lightning ids even when the CLI lists them", () => {
    expect(isAllowlistedModelId("swe-2-high-lightning")).toBe(false);
    expect(isAllowlistedModelId("swe-1-7-lightning")).toBe(false);
    expect(() => resolveListedModel("swe-2-high-lightning", ids)).toThrow(/lightning models are not allowed/);
    expect(() => resolveListedModel("SWE-1.7 Lightning", ids)).toThrow(/lightning models are not allowed/);
  });

  it("refuses ids outside the swe-2 prefix and ids the CLI did not list", () => {
    expect(() => resolveListedModel("claude-opus-5", ids)).toThrow(/only swe-2 variants are allowed/);
    expect(() => resolveListedModel("swe", ids)).toThrow(/only swe-2 variants are allowed/);
    expect(() => resolveListedModel("swe-20-max", ids)).toThrow(/only swe-2 variants are allowed/);
    expect(() => resolveListedModel("swe-2", ids)).toThrow(/not present in devin models list/);
  });
});

describe("kill switch", () => {
  it("runs only when DEVIN_WORKER_ENABLED is exactly true", async () => {
    const calls: string[] = [];
    const boom = async () => {
      calls.push("called");
      return { stdout: "", stderr: "", code: 0, timedOut: false };
    };
    for (const value of [undefined, "", "false", "1", "TRUE", "yes"]) {
      const env: Record<string, string> = {};
      if (value !== undefined) env.DEVIN_WORKER_ENABLED = value;
      const code = await main(["--model", "swe-2-high-lightning"], {
        env,
        execFile: boom,
        spawnCommand: boom,
        log: () => { /* empty */ },
        warn: () => { /* empty */ },
      });
      expect(code).toBe(EXIT.OK);
    }
    expect(calls).toEqual([]);
  });
});

describe("pilot end dates", () => {
  it("formats calendar days in Europe/Amsterdam", () => {
    expect(calendarDate(new Date("2026-11-29T22:30:00.000Z"))).toBe("2026-11-29");
    expect(calendarDate(new Date("2026-11-29T23:30:00.000Z"))).toBe("2026-11-30");
  });

  it("allows a model through the inclusive end date and refuses the next Amsterdam day", () => {
    const swe2Open = assertPilotOpen({
      modelId: "swe-2-high",
      now: new Date("2026-11-29T22:30:00.000Z"),
      swe2Until: DEFAULT_PILOT_UNTIL_SWE2,
      flashUntil: DEFAULT_PILOT_UNTIL_FLASH,
    });
    expect(swe2Open.today).toBe("2026-11-29");
    expect(() => assertPilotOpen({
      modelId: "swe-2-high",
      now: new Date("2026-11-29T23:30:00.000Z"),
      swe2Until: DEFAULT_PILOT_UNTIL_SWE2,
      flashUntil: DEFAULT_PILOT_UNTIL_FLASH,
    })).toThrow(/through 2026-11-29/);

    expect(assertPilotOpen({
      modelId: "swe-2-flash-max",
      now: new Date("2026-11-29T23:30:00.000Z"),
      swe2Until: DEFAULT_PILOT_UNTIL_SWE2,
      flashUntil: DEFAULT_PILOT_UNTIL_FLASH,
    }).family).toBe("SWE-2 Flash");
    expect(() => assertPilotOpen({
      modelId: "swe-2-flash-medium",
      now: new Date("2026-12-03T23:30:00.000Z"),
      swe2Until: DEFAULT_PILOT_UNTIL_SWE2,
      flashUntil: DEFAULT_PILOT_UNTIL_FLASH,
    })).toThrow(/through 2026-12-03/);
  });

  it("keeps the default date, accepts an override, and treats an empty value as no deadline", () => {
    expect(resolvePilotUntil(undefined, DEFAULT_PILOT_UNTIL_SWE2)).toBe("2026-11-29");
    expect(resolvePilotUntil("2026-12-31", DEFAULT_PILOT_UNTIL_SWE2)).toBe("2026-12-31");
    expect(resolvePilotUntil("  ", DEFAULT_PILOT_UNTIL_SWE2)).toBeNull();
    expect(() => resolvePilotUntil("2026-13-01", DEFAULT_PILOT_UNTIL_SWE2)).toThrow(/YYYY-MM-DD/);
    expect(assertPilotOpen({
      modelId: "swe-2-medium",
      now: new Date("2027-06-01T12:00:00.000Z"),
      swe2Until: null,
      flashUntil: null,
    }).until).toBeNull();
    expect(assertPilotOpen({
      modelId: "swe-2-medium",
      now: new Date("2026-12-01T12:00:00.000Z"),
      swe2Until: "2026-12-31",
      flashUntil: DEFAULT_PILOT_UNTIL_FLASH,
    }).until).toBe("2026-12-31");
  });
});

describe("lanes and timeout", () => {
  it("defaults to one lane and 30 minutes, and rejects values above the cap", () => {
    expect(resolveMaxLanes(undefined)).toBe(1);
    expect(resolveMaxLanes("4")).toBe(4);
    expect(() => resolveMaxLanes("5")).toThrow(/1 to 4/);
    expect(() => resolveMaxLanes("0")).toThrow(/1 to 4/);
    expect(resolveTimeoutMs(undefined)).toBe(DEFAULT_TIMEOUT_MS);
    expect(resolveTimeoutMs("1800000")).toBe(DEFAULT_TIMEOUT_MS);
    expect(() => resolveTimeoutMs("0")).toThrow(/positive integer/);
    expect(resolveLaneWaitMs(undefined)).toBe(15_000);
    expect(resolveLaneWaitMs("0")).toBe(0);
  });

  it("never runs more than the lane cap at once", async () => {
    let active = 0;
    let peak = 0;
    await runWithLanes([1, 2, 3, 4, 5, 6], 4, async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((done) => setTimeout(done, 15));
      active -= 1;
      return "ok";
    });
    expect(peak).toBe(4);
  });

  it("reuses a lane after release and refuses a live one", async () => {
    const { work } = await tempDirs();
    const first = await acquireLane(work, 1, { waitMs: 0 });
    await expect(acquireLane(work, 1, { waitMs: 0 })).rejects.toThrow(/lanes are busy/);
    await first.release();
    const second = await acquireLane(work, 1, { waitMs: 0 });
    await second.release();

    await mkdir(join(work, "lanes"), { recursive: true });
    await writeFile(join(work, "lanes", "0"), "424242\n");
    await expect(acquireLane(work, 1, { waitMs: 0, isPidAlive: () => true })).rejects.toThrow(/busy/);
    const stolen = await acquireLane(work, 1, { waitMs: 0, isPidAlive: () => false });
    await stolen.release();
  });

  it("stops waiting for a lane when termination arrives", async () => {
    const { repo, work } = await tempDirs();
    const occupied = await acquireLane(work, 1, { waitMs: 0, pid: 111 });
    const signalTarget = new EventEmitter();
    const calls: string[][] = [];

    const outcome = await runWorker(taskArgs(repo), {
      env: enabledEnv(work, { DEVIN_WORKER_LANE_WAIT_MS: "1000" }),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      signalTarget,
      isPidAlive: () => true,
      sleep: async () => {
        signalTarget.emit("SIGTERM");
      },
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        calls.push([command, ...args]);
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        throw new Error("Repository work must not start after shutdown.");
      },
      spawnCommand: async () => {
        throw new Error("Devin must not start after shutdown.");
      },
    });

    expect(outcome.exitCode).toBe(EXIT.FAILED);
    expect(outcome.results[0]?.message).toMatch(/stopping after SIGTERM/);
    expect(calls).toEqual([["devin", "models", "list", "--format", "json"]]);
    await occupied.release();
  });

  it("rechecks shutdown before fetching and creating a task worktree", async () => {
    for (const stopPoint of ["after-lane", "after-base", "after-fetch", "during-lane-marker"] as const) {
      const { root, repo, work } = await tempDirs();
      const origin = join(root, "origin.git");
      execFileSync("git", ["init", "--bare", "--initial-branch=main", origin], { encoding: "utf8" });
      execFileSync("git", ["init", "--initial-branch=main", repo], { encoding: "utf8" });
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
      git("config", "user.name", "Worker Test");
      git("config", "user.email", "worker-test@example.invalid");
      git("config", "commit.gpgsign", "false");
      await writeFile(join(repo, "README.md"), "test repo\n");
      git("add", "README.md");
      git("commit", "-m", "test: create worker base");
      git("remote", "add", "origin", origin);
      git("push", "-u", "origin", "main");
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

      const signalTarget = new EventEmitter();
      const calls: string[][] = [];
      const outcome = await runWorker(taskArgs(repo), {
        env: enabledEnv(work),
        now: () => new Date("2026-11-12T12:00:00.000Z"),
        signalTarget,
        acquireLane: async () => {
          if (stopPoint === "after-lane") signalTarget.emit("SIGTERM");
          return {
            slot: 0,
            release: async () => {},
            markProcessGroupStarting: async () => {
              if (stopPoint === "during-lane-marker") signalTarget.emit("SIGTERM");
            },
            setProcessGroupId: async () => {},
          };
        },
        execFile: async (command: string, args: string[], options: { cwd: string }) => {
          const head = managedHead(command, args, options);
          if (head) return head;
          calls.push([command, ...args]);
          if (command === "devin") return { stdout: CATALOG, stderr: "" };
          const result = await defaultExecFile(command, args, options);
          if (
            stopPoint === "after-base"
            && command === "git"
            && args[0] === "symbolic-ref"
            && args.includes("refs/remotes/origin/HEAD")
          ) {
            signalTarget.emit("SIGTERM");
          }
          if (stopPoint === "after-fetch" && command === "git" && args[0] === "fetch") {
            signalTarget.emit("SIGTERM");
          }
          return result;
        },
        spawnCommand: async () => {
          throw new Error("Devin must not start after shutdown.");
        },
      });

      const gitCalls = calls.filter(([command]) => command === "git").map(([, ...args]) => args);
      expect(outcome.exitCode, stopPoint).toBe(EXIT.FAILED);
      expect(outcome.results[0]?.message, stopPoint).toMatch(/stopping after SIGTERM/);
      expect(gitCalls.some(([subcommand]) => subcommand === "fetch"), stopPoint)
        .toBe(["after-fetch", "during-lane-marker"].includes(stopPoint));
      expect(gitCalls.some(([subcommand, action]) => subcommand === "worktree" && action === "add"), stopPoint)
        .toBe(stopPoint === "during-lane-marker");
    }
  });

  it("retains task and lane claims when Devin's process group may still be active", async () => {
    const { repo, work } = await tempDirs();
    const processGroupId = 424242;
    const outcome = await runWorker(taskArgs(repo), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async (
        _command: string,
        _args: string[],
        options: { onProcessGroup?: (pid: number) => Promise<void> },
      ) => {
        await options.onProcessGroup?.(processGroupId);
        const error = Object.assign(
          new Error("Devin process group did not stop after termination."),
          { preserveProcessGroupClaims: true },
        );
        throw error;
      },
    });

    expect(outcome.exitCode).toBe(EXIT.FAILED);
    const laneFile = join(work, "lanes", "0");
    const [, laneToken] = (await readFile(laneFile, "utf8")).trim().split(/\s+/);
    expect(await readFile(`${laneFile}.process-group-${laneToken}`, "utf8")).toBe(`${processGroupId}\n`);

    const branch = taskPaths(work, { issue: "CHEF-123", task: "Fix the race" }, repo).branch;
    const lockId = createHash("sha256").update(`${repo}\0${branch}`).digest("hex");
    const taskLockPath = join(work, "task-locks", `${lockId}.json`);
    const taskLock = JSON.parse(await readFile(taskLockPath, "utf8"));
    expect(await readFile(`${taskLockPath}.process-group-${taskLock.token}`, "utf8")).toBe(`${processGroupId}\n`);
  });

  it("releases a lane if termination arrives while its claim completes", async () => {
    const { work } = await tempDirs();
    let checks = 0;

    await expect(acquireLane(work, 1, {
      waitMs: 0,
      shutdownSignal: () => (++checks === 1 ? null : "SIGINT"),
    })).rejects.toThrow(/stopping after SIGINT/);
    expect(await readdir(join(work, "lanes"))).toEqual([]);
  });

  it("publishes the lane file in one step and leaves another owner's lane alone", async () => {
    const { work } = await tempDirs();
    const laneFile = join(work, "lanes", "0");
    const mine = await acquireLane(work, 1, { waitMs: 0, pid: 111 });
    // The claim is visible with its full content: no zero-byte window that reads
    // as pid 0, and the temp file used for the atomic link is gone.
    expect((await readFile(laneFile, "utf8")).split("\n")[0]).toBe("111");
    expect(await readdir(join(work, "lanes"))).toEqual(["0"]);

    // Another worker reclaimed the lane after this pid "died".
    await writeFile(laneFile, "222\n");
    await mine.release();
    expect(await readFile(laneFile, "utf8")).toBe("222\n");
    await expect(acquireLane(work, 1, { waitMs: 0, isPidAlive: () => true })).rejects.toThrow(/busy/);
    expect(await readFile(laneFile, "utf8")).toBe("222\n");
  });

  it("retries a lane whose previous owner released it before the claim read", async () => {
    const { work } = await tempDirs();
    const laneFile = join(work, "lanes", "0");
    let firstClaim = true;
    let released = false;
    const linkImpl = async (source: string, destination: string) => {
      if (firstClaim) {
        firstClaim = false;
        await writeFile(destination, "424242\n");
        throw Object.assign(new Error("lane was claimed"), { code: "EEXIST" });
      }
      return link(source, destination);
    };
    const readFileImpl = async (path: string, encoding: BufferEncoding) => {
      if (path === laneFile && !released) {
        released = true;
        await rm(path, { force: true });
        throw Object.assign(new Error("lane was released"), { code: "ENOENT" });
      }
      return readFile(path, encoding);
    };

    const lane = await acquireLane(work, 1, {
      waitMs: 0,
      link: linkImpl,
      readFile: readFileImpl,
    });
    await lane.release();
    expect(released).toBe(true);
    expect(await readdir(join(work, "lanes"))).toEqual([]);
  });

  it("serializes competing stale-lane reclamation", async () => {
    const { work } = await tempDirs();
    const laneFile = join(work, "lanes", "0");
    await mkdir(join(work, "lanes"), { recursive: true });
    await writeFile(laneFile, "424242\nstale-token\n");
    const isPidAlive = (pid: number) => [process.pid, 111, 222].includes(pid);
    const results = await Promise.allSettled([
      acquireLane(work, 1, { waitMs: 0, pid: 111, isPidAlive }),
      acquireLane(work, 1, { waitMs: 0, pid: 222, isPidAlive }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    for (const result of results) {
      if (result.status === "fulfilled") await result.value.release();
    }
  });

  it("reclaims a mutation lock whose owner is dead or whose metadata publication was interrupted", async () => {
    const { work } = await tempDirs();
    await mkdir(join(work, "lanes"), { recursive: true });
    await writeFile(join(work, "lanes", "0"), "424242\nstale-token\n");
    const mutation = join(work, "locks", "mutation");
    await mkdir(mutation, { recursive: true });
    await writeFile(join(mutation, "owner.json"), JSON.stringify({ pid: 424242, token: "dead-owner" }));

    const recovered = await acquireLane(work, 1, {
      waitMs: 100,
      isPidAlive: () => false,
    });
    await recovered.release();
    expect(await readdir(join(work, "locks"))).not.toContain("mutation");

    await mkdir(mutation, { recursive: true });
    const recoveredWithoutOwner = await acquireLane(work, 1, {
      waitMs: 100,
      isPidAlive: () => false,
    });
    await recoveredWithoutOwner.release();
  });

  it("reclaims a start marker only after the recorded session evidence is absent", async () => {
    const { work } = await tempDirs();
    const owner = await acquireLane(work, 1, { waitMs: 0, pid: 111 });
    await owner.markProcessGroupStarting("/worker-evidence/session-export.json");

    await expect(acquireLane(work, 1, {
      waitMs: 0,
      pid: 222,
      isPidAlive: () => false,
      isDevinSessionActive: () => true,
    })).rejects.toThrow(/lanes are busy/);

    const recovered = await acquireLane(work, 1, {
      waitMs: 0,
      pid: 222,
      isPidAlive: () => false,
      isDevinSessionActive: () => false,
    });
    await recovered.release();
  });

  it("rechecks a preserved lane process group even when the owner pid still belongs to this worker", async () => {
    const { work } = await tempDirs();
    const owner = await acquireLane(work, 1, { waitMs: 0, pid: 111 });
    await owner.markProcessGroupStarting("/worker-evidence/session-export.json");
    await owner.setProcessGroupId(333);
    await owner.markProcessGroupPreserved();

    const recovered = await acquireLane(work, 1, {
      waitMs: 0,
      pid: 111,
      isPidAlive: () => true,
      isProcessGroupAlive: () => false,
    });
    await recovered.release();
  });

  it("does not reclaim a dead worker lane while its Devin process group is active", async () => {
    const { work } = await tempDirs();
    const owner = await acquireLane(work, 1, { waitMs: 0, pid: 111 });
    await owner.markProcessGroupStarting();

    await expect(acquireLane(work, 1, {
      waitMs: 0,
      pid: 222,
      isPidAlive: () => false,
      isProcessGroupAlive: () => false,
    })).rejects.toThrow(/lanes are busy/);

    await owner.setProcessGroupId(333);
    let processGroupAlive = true;
    await expect(acquireLane(work, 1, {
      waitMs: 0,
      pid: 222,
      isPidAlive: () => false,
      isProcessGroupAlive: (processGroupId: number) => processGroupAlive && processGroupId === 333,
    })).rejects.toThrow(/lanes are busy/);

    processGroupAlive = false;
    const recovered = await acquireLane(work, 1, {
      waitMs: 0,
      pid: 222,
      isPidAlive: () => false,
      isProcessGroupAlive: () => false,
    });
    await recovered.release();
  });

  it("does not publish an ownerless mutation lock after metadata write failure", async () => {
    const { work } = await tempDirs();
    await mkdir(join(work, "lanes"), { recursive: true });
    await writeFile(join(work, "lanes", "0"), "424242\nstale-token\n");
    let failOwnerWrite = true;
    const writeFileImpl = async (
      filePath: string,
      contents: string,
      options?: { mode?: number },
    ) => {
      if (basename(filePath) === "owner.json" && failOwnerWrite) {
        failOwnerWrite = false;
        throw Object.assign(new Error("simulated metadata write failure"), { code: "EIO" });
      }
      return writeFile(filePath, contents, options);
    };

    await expect(acquireLane(work, 1, {
      waitMs: 0,
      isPidAlive: () => false,
      writeFile: writeFileImpl,
    })).rejects.toThrow(/simulated metadata write failure/);
    expect(await readdir(join(work, "locks"))).not.toContain("mutation");

    const recovered = await acquireLane(work, 1, { waitMs: 0, isPidAlive: () => false });
    await recovered.release();
  });

  it("surfaces mutation-lock owner read errors during release", async () => {
    const { work } = await tempDirs();
    const ownerPath = join(work, "locks", "mutation", "owner.json");
    await mkdir(join(work, "lanes"), { recursive: true });
    await writeFile(join(work, "lanes", "0"), "424242\nstale-token\n");
    let failedRead = false;
    const readFileImpl = async (path: string, encoding: BufferEncoding) => {
      if (path === ownerPath && !failedRead) {
        failedRead = true;
        throw Object.assign(new Error("temporary mutation owner read failure"), { code: "EIO" });
      }
      return readFile(path, encoding);
    };

    await expect(acquireLane(work, 1, {
      waitMs: 0,
      isPidAlive: () => false,
      readFile: readFileImpl,
    })).rejects.toThrow(/temporary mutation owner read failure/);
    expect(failedRead).toBe(true);
  });
});

describe("task identity locks", () => {
  it("prevents duplicate tasks while allowing the same task in another repository", async () => {
    const { work } = await tempDirs();
    const branch = "devin/CHEF-123-fix-the-race";
    const isPidAlive = (pid: number) => [111, 222].includes(pid);
    const release = await acquireTaskLock(work, "/repos/one", branch, { pid: 111, isPidAlive });
    await expect(acquireTaskLock(work, "/repos/one", branch, { pid: 222, isPidAlive })).rejects.toThrow(/already owns this task/);
    const releaseOtherRepo = await acquireTaskLock(work, "/repos/two", branch, { pid: 222, isPidAlive });
    await releaseOtherRepo();
    await release();
    const releaseAgain = await acquireTaskLock(work, "/repos/one", branch, { pid: 222, isPidAlive });
    await releaseAgain();
  });

  it("keeps a task release retryable after a transient owner read failure", async () => {
    const { work } = await tempDirs();
    const branch = "devin/CHEF-123-fix-the-race";
    const lockId = createHash("sha256").update(`/repos/one\0${branch}`).digest("hex");
    const taskLock = join(work, "task-locks", `${lockId}.json`);
    let taskLockReads = 0;
    const readFileImpl = async (path: string, encoding: BufferEncoding) => {
      if (path === taskLock && ++taskLockReads === 2) {
        throw Object.assign(new Error("temporary read failure"), { code: "EIO" });
      }
      return readFile(path, encoding);
    };
    const release = await acquireTaskLock(work, "/repos/one", branch, {
      pid: 111,
      isPidAlive: () => false,
      readFile: readFileImpl,
    });

    await expect(release()).rejects.toThrow(/temporary read failure/);
    await release();
    await expect(readFile(taskLock, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not reclaim a dead task lock while its Devin process group is active", async () => {
    const { work } = await tempDirs();
    const branch = "devin/CHEF-123-fix-the-race";
    const release = await acquireTaskLock(work, "/repos/one", branch, { pid: 111 });
    await release.markProcessGroupStarting();
    await release.setProcessGroupId(444);

    await expect(acquireTaskLock(work, "/repos/one", branch, {
      pid: 222,
      isPidAlive: () => false,
      isProcessGroupAlive: (processGroupId: number) => processGroupId === 444,
    })).rejects.toThrow(/already owns this task/);

    const reclaim = await acquireTaskLock(work, "/repos/one", branch, {
      pid: 222,
      isPidAlive: () => false,
      isProcessGroupAlive: () => false,
    });
    await reclaim();
    await release();
  });

  it("rechecks a preserved task-lock process group even while the worker pid is alive", async () => {
    const { work } = await tempDirs();
    const branch = "devin/CHEF-123-fix-the-race";
    const release = await acquireTaskLock(work, "/repos/one", branch, { pid: 111 });
    await release.markProcessGroupStarting("/worker-evidence/session-export.json");
    await release.setProcessGroupId(444);
    await release.markProcessGroupPreserved();

    const reclaim = await acquireTaskLock(work, "/repos/one", branch, {
      pid: 111,
      isPidAlive: () => true,
      isProcessGroupAlive: () => false,
    });
    await reclaim();
  });

  it("releases the mutation lock atomically while another task claims it", async () => {
    const { work } = await tempDirs();
    const lockDir = join(work, "locks", "mutation");
    let releaseWindow = false;
    let notifyReleaseStarted = () => {};
    const releaseStarted = new Promise<void>((resolve) => {
      notifyReleaseStarted = resolve;
    });
    let notifyContenderClaimed = () => {};
    const contenderClaimed = new Promise<void>((resolve) => {
      notifyContenderClaimed = resolve;
    });
    const rmImpl = async (
      path: string,
      options?: { force?: boolean; recursive?: boolean },
    ) => {
      if (path === lockDir) {
        await rm(join(lockDir, "owner.json"), { force: true });
        releaseWindow = true;
        notifyReleaseStarted();
        await contenderClaimed;
        throw Object.assign(new Error("mutation directory was replaced"), { code: "ENOTEMPTY" });
      }
      if (path.startsWith(join(work, "locks", ".mutation-release-"))) {
        releaseWindow = true;
        notifyReleaseStarted();
        await contenderClaimed;
      }
      return rm(path, options);
    };
    const renameImpl = async (source: string, destination: string) => {
      try {
        await rename(source, destination);
      } catch (error) {
        if (
          releaseWindow
          && destination === lockDir
          && error instanceof Error
          && "code" in error
          && error.code === "ENOTEMPTY"
        ) {
          await rm(destination, { recursive: true, force: true });
          await rename(source, destination);
        } else {
          throw error;
        }
      }
      if (releaseWindow && destination === lockDir) notifyContenderClaimed();
    };
    const commonOptions = { rename: renameImpl, rm: rmImpl };

    const first = acquireTaskLock(work, "/repos/one", "task-one", {
      ...commonOptions,
      pid: 111,
      isPidAlive: () => false,
    });
    await releaseStarted;
    const second = acquireTaskLock(work, "/repos/one", "task-two", {
      ...commonOptions,
      pid: 222,
      isPidAlive: () => false,
    });
    const results = await Promise.allSettled([first, second]);

    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    const releases = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    await Promise.all(releases.map((release) => release()));
  });

  it("namespaces worktree and artifact paths by repository", async () => {
    const { work } = await tempDirs();
    const task = { issue: "CHEF-123", task: "Fix the race" };
    const first = taskPaths(work, task, "/repos/one");
    const second = taskPaths(work, task, "/repos/two");
    expect(first.branch).toBe(second.branch);
    expect(first.worktreePath).not.toBe(second.worktreePath);
    expect(first.exportPath).not.toBe(second.exportPath);
    expect(first.stdoutPath).not.toBe(second.stdoutPath);
  });
});

describe("worker signal forwarding", () => {
  it("forwards termination to active children and removes its handlers", () => {
    const target = new EventEmitter();
    const forwarded: string[] = [];
    const children = new Map([["child", (signal: string) => forwarded.push(signal)]]);
    const controller = installSignalForwarding(target, children);
    target.emit("SIGTERM");
    expect(controller.signal).toBe("SIGTERM");
    expect(forwarded).toEqual(["SIGTERM"]);
    controller.dispose();
    target.emit("SIGINT");
    expect(forwarded).toEqual(["SIGTERM"]);
  });
});

describe("child output", () => {
  it("terminates Devin and rejects if an output stream cannot be written", async () => {
    const { root } = await tempDirs();
    const badLog = join(root, "not-a-file");
    await mkdir(badLog);
    await expect(defaultSpawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        cwd: root,
        env: process.env,
        stdoutPath: badLog,
        stderrPath: join(root, "stderr.log"),
        timeoutMs: 10_000,
      },
    )).rejects.toThrow(/Could not write Devin stdout log/);
  });

  it("terminates Devin if a child output stream errors", async () => {
    const { root } = await tempDirs();
    const child = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const signals: string[] = [];
    Object.assign(child, {
      pid: 2_147_483_647,
      stdout,
      stderr,
      kill: (signal: string) => {
        signals.push(signal);
        queueMicrotask(() => child.emit("close", null, signal));
        return true;
      },
    });
    const outcome = defaultSpawn("devin", [], {
      cwd: root,
      env: process.env,
      stdoutPath: join(root, "stdout.log"),
      stderrPath: join(root, "stderr.log"),
      timeoutMs: 10_000,
      spawnImpl: () => child,
    });
    stdout.emit("error", Object.assign(new Error("source stream failed"), { code: "EIO" }));
    await expect(outcome).rejects.toThrow(/Could not read Devin stdout stream/);
    expect(signals).toEqual(["SIGTERM"]);
  });

  it("rejects a log write error that arrives after the child closes", async () => {
    const { root } = await tempDirs();
    const stdout = new Writable({
      write(_chunk, _encoding, callback) {
        setTimeout(() => {
          callback(Object.assign(new Error("disk full"), { code: "ENOSPC" }));
        }, 20);
      },
    });
    await expect(defaultSpawn(
      process.execPath,
      ["-e", "process.stdout.write('done')"],
      {
        cwd: root,
        env: process.env,
        stdoutPath: join(root, "stdout.log"),
        stderrPath: join(root, "stderr.log"),
        timeoutMs: 10_000,
        createWriteStreamImpl: (path: string) => path.endsWith("stdout.log")
          ? stdout
          : new Writable({ write(_chunk, _encoding, callback) { callback(); } }),
      },
    )).rejects.toThrow(/Could not write Devin stdout log/);
  });

  it("stops detached grandchildren before releasing Devin's process group", async () => {
    if (process.platform === "win32") return;
    const { root } = await tempDirs();
    let processGroupId: number | undefined;
    await expect(defaultSpawn(
      process.execPath,
      [
        "-e",
        "const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); process.exit(0);",
      ],
      {
        cwd: root,
        env: process.env,
        stdoutPath: join(root, "stdout.log"),
        stderrPath: join(root, "stderr.log"),
        timeoutMs: 10_000,
        spawnImpl: (command: string, args: string[], options: Parameters<typeof spawnChild>[2]) => {
          const child = spawnChild(command, args, options);
          processGroupId = child.pid;
          return child;
        },
      },
    )).resolves.toMatchObject({ code: 0 });

    if (!processGroupId) throw new Error("Expected Devin process group id.");
    expect(() => process.kill(-processGroupId, 0)).toThrow();
  });

  it("does not time out after Devin exits while a descendant holds its log pipes", async () => {
    if (process.platform === "win32") return;
    const { root } = await tempDirs();
    let processGroupId: number | undefined;
    const result = await defaultSpawn(
      process.execPath,
      [
        "-e",
        "const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' }); process.exit(0);",
      ],
      {
        cwd: root,
        env: process.env,
        stdoutPath: join(root, "stdout.log"),
        stderrPath: join(root, "stderr.log"),
        timeoutMs: 1_000,
        spawnImpl: (command: string, args: string[], options: Parameters<typeof spawnChild>[2]) => {
          const child = spawnChild(command, args, options);
          processGroupId = child.pid;
          return child;
        },
      },
    );

    expect(result).toMatchObject({ code: 0, signal: null, timedOut: false });
    if (!processGroupId) throw new Error("Expected Devin process group id.");
    expect(() => process.kill(-processGroupId, 0)).toThrow();
  });

  it("bounds the wait for a Devin log stream to close", async () => {
    const { root } = await tempDirs();
    const blockedLog = new Writable({
      write() {},
    });

    await expect(defaultSpawn(
      process.execPath,
      ["-e", "process.stdout.write('blocked'); process.exit(0);"],
      {
        cwd: root,
        env: process.env,
        stdoutPath: join(root, "stdout.log"),
        stderrPath: join(root, "stderr.log"),
        timeoutMs: 10_000,
        createWriteStreamImpl: (path: string) => path.endsWith("stdout.log")
          ? blockedLog
          : new Writable({ write(_chunk, _encoding, callback) { callback(); } }),
      },
    )).rejects.toThrow(/ETIMEDOUT/);
  }, 10_000);

  it("records the detached Devin process-group id before completing", async () => {
    const { root } = await tempDirs();
    const processGroupIds: number[] = [];

    const result = await defaultSpawn(
      process.execPath,
      ["-e", "setTimeout(() => process.exit(0), 25)"],
      {
        cwd: root,
        env: process.env,
        stdoutPath: join(root, "stdout.log"),
        stderrPath: join(root, "stderr.log"),
        timeoutMs: 1_000,
        onProcessGroup: async (processGroupId: number) => {
          processGroupIds.push(processGroupId);
        },
      },
    );

    expect(result).toMatchObject({ code: 0, timedOut: false });
    expect(processGroupIds).toHaveLength(1);
    expect(processGroupIds[0]).toBeGreaterThan(0);
  });

  it("drains child output before closing the log stream", async () => {
    const { root } = await tempDirs();
    const expectedBytes = 512 * 1024;
    let writtenBytes = 0;
    const child = new EventEmitter();
    const stdout = new EventEmitter() as EventEmitter & {
      pipe: (destination: Writable) => Writable;
      unpipe: (destination: Writable) => void;
    };
    const stderr = new EventEmitter() as EventEmitter & {
      pipe: (destination: Writable) => Writable;
      unpipe: (destination: Writable) => void;
    };
    stdout.pipe = (destination) => {
      setImmediate(() => {
        child.emit("exit", 0, null);
        setImmediate(() => {
          destination.write(Buffer.alloc(expectedBytes, 120));
          child.emit("close", 0, null);
        });
      });
      return destination;
    };
    stdout.unpipe = () => {};
    stderr.pipe = (destination) => destination;
    stderr.unpipe = () => {};
    Object.assign(child, { pid: 1234, stdout, stderr, kill: () => true });
    const logStream = new Writable({
      write(chunk, _encoding, callback) {
        writtenBytes += chunk.length;
        callback();
      },
    });

    const result = await defaultSpawn(
      "devin",
      [],
      {
        cwd: root,
        env: process.env,
        stdoutPath: join(root, "stdout.log"),
        stderrPath: join(root, "stderr.log"),
        timeoutMs: 10_000,
        spawnImpl: () => child,
        waitForProcessGroupImpl: async () => true,
        createWriteStreamImpl: (path: string) => path.endsWith("stdout.log")
          ? logStream
          : new Writable({ write(_chunk, _encoding, callback) { callback(); } }),
      },
    );

    expect(result).toMatchObject({ code: 0, timedOut: false });
    expect(writtenBytes).toBe(expectedBytes);
  });

  it("marks process-group claims to retain when shutdown cannot be confirmed", async () => {
    const { root } = await tempDirs();

    await expect(defaultSpawn(
      process.execPath,
      ["-e", "setTimeout(() => process.exit(0), 25)"],
      {
        cwd: root,
        env: process.env,
        stdoutPath: join(root, "stdout.log"),
        stderrPath: join(root, "stderr.log"),
        timeoutMs: 1_000,
        waitForProcessGroupImpl: async () => false,
      },
    )).rejects.toMatchObject({
      message: "Devin process group did not stop after termination.",
      preserveProcessGroupClaims: true,
    });
  });
});

describe("argument parsing", () => {
  const boom = async () => ({ stdout: CATALOG, stderr: "" });

  it("accepts inline task text that starts with -- and mentions a cloud host", async () => {
    const { repo, work } = await tempDirs();
    const spawnArgs: string[][] = [];
    const task = "--fix the race and mention api.devin.ai in the docs";
    const outcome = await runWorker(
      ["--issue", "CHEF-123", "--repo", repo, "--model", "swe-2-medium", `--task=${task}`],
      {
        env: enabledEnv(work),
        now: () => new Date("2026-11-12T12:00:00.000Z"),
        execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
          const head = managedHead(command, args, options);
          if (head) return head;
          if (command === "devin") return { stdout: CATALOG, stderr: "" };
          if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
          if (command === "git" && args[0] === "symbolic-ref") {
            throw Object.assign(new Error("origin/HEAD is not set"), { code: 1, stderr: "" });
          }
          if (args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
            return { stdout: `${COMMIT_SHA}\n`, stderr: "" };
          }
          if (args[0] === "status") return { stdout: " M src/app.ts\n", stderr: "" };
          if (command === "gh" && args[0] === "repo") return { stdout: "main\n", stderr: "" };
          if (command === "gh") return { stdout: "https://github.com/example/repo/pull/12\n", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        spawnCommand: async (_command: string, args: string[]) => {
          spawnArgs.push([...args]);
          return { code: 0, signal: null, timedOut: false };
        },
      },
    );
    expect(outcome.exitCode).toBe(EXIT.OK);
    expect(spawnArgs[0]).toContain(`--print=${task}`);
  });

  it("refuses a bare flag with no operand and an unknown key", async () => {
    const { repo, work } = await tempDirs();
    const warnings: string[] = [];
    const warn = (message: string) => warnings.push(message);
    const bare = await main(["--issue", "CHEF-123", "--repo", repo, "--model", "swe-2-medium", "--task"], {
      env: enabledEnv(work),
      execFile: boom,
      spawnCommand: boom,
      log: () => { /* empty */ },
      warn,
    });
    expect(bare).toBe(EXIT.USAGE);
    expect(warnings.join("\n")).toMatch(/Missing value for --task/);

    warnings.length = 0;
    const unknown = await main([...taskArgs(repo), "--nope=1"], {
      env: enabledEnv(work),
      execFile: boom,
      spawnCommand: boom,
      log: () => { /* empty */ },
      warn,
    });
    expect(unknown).toBe(EXIT.USAGE);
    expect(warnings.join("\n")).toMatch(/Unknown argument "--nope"/);
  });

  it("names a refused flag without echoing its value", async () => {
    const value = "cloud-session-value-abc";
    expect(() => assertNoCloudRoute({}, [`--cloud=${value}`])).toThrow(/\(--cloud\)/);
    expect(() => assertNoCloudRoute({}, [`--cloud=${value}`])).not.toThrow(value);
    const token = "abc123";
    expect(() => assertNoCloudRoute({}, [`https://api.devin.ai/sessions?token=${token}`])).toThrow(/a Devin cloud argument/);
    expect(() => assertNoCloudRoute({}, [`https://api.devin.ai/sessions?token=${token}`])).not.toThrow(`token=${token}`);

    const { repo, work } = await tempDirs();
    const warnings: string[] = [];
    const code = await main([...taskArgs(repo), `--cloud=${value}`], {
      env: enabledEnv(work),
      execFile: boom,
      spawnCommand: boom,
      log: () => { /* empty */ },
      warn: (message: string) => warnings.push(message),
    });
    expect(code).toBe(EXIT.USAGE);
    expect(warnings.join("\n")).toMatch(/--cloud/);
    expect(warnings.join("\n")).not.toContain(value);
  });
});

describe("devin command construction", () => {
  it("builds the headless sandbox argv without a shell", () => {
    const task = "say \"hi\"; touch /tmp/pwn";
    expect(buildDevinArgv({
      model: "swe-2-high",
      task,
      exportPath: "/var/lib/devin-worker/exports/CHEF-9-say-hi.json",
    })).toEqual([
      "--model",
      "swe-2-high",
      `--print=${task}`,
      "--sandbox",
      "--export",
      "/var/lib/devin-worker/exports/CHEF-9-say-hi.json",
    ]);
    expect(buildDevinArgv({
      model: "swe-2-high",
      task: "--fix the race",
      exportPath: "/var/lib/devin-worker/exports/CHEF-9-fix-the-race.json",
    })).toContain("--print=--fix the race");
  });

  it("asks the mocked devin binary for the catalog, then runs that exact argv", async () => {
    const { repo, work } = await tempDirs();
    const repoIdentity = createHash("sha256").update(repo).digest("hex");
    const artifactName = `${repoIdentity}-CHEF-123-say-hi-touch-tmp-pwn`;
    const execCalls: { command: string; args: string[] }[] = [];
    const spawnCalls: { command: string; args: string[]; cwd: string; timeoutMs: number; shell: boolean }[] = [];
    const task = "say \"hi\"; touch /tmp/pwn";
    const outcome = await runWorker(taskArgs(repo, "swe-2-medium", task), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        execCalls.push({ command, args: [...args] });
        if (command === "devin" && args[0] === "models") return { stdout: CATALOG, stderr: "" };
        if (command === "git" && args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        if (command === "git" && args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
        if (command === "git" && args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
          return { stdout: `${COMMIT_SHA}\n`, stderr: "" };
        }
        if (command === "git" && args[0] === "status") return { stdout: " M src/app.ts\n", stderr: "" };
        if (command === "gh" && args[0] === "pr") return { stdout: "https://github.com/example/repo/pull/7\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async (command: string, args: string[], options: { cwd: string; timeoutMs: number; shell: boolean }) => {
        spawnCalls.push({
          command,
          args: [...args],
          cwd: options.cwd,
          timeoutMs: options.timeoutMs,
          shell: options.shell,
        });
        return { code: 0, signal: null, timedOut: false };
      },
    });

    expect(outcome.exitCode).toBe(EXIT.OK);
    expect(outcome.route).toBe(LOCAL_CLI_ROUTE);
    expect(execCalls[0]).toEqual({ command: "devin", args: ["models", "list", "--format", "json"] });
    const exportPath = join(work, "exports", `${artifactName}.json`);
    expect(spawnCalls).toEqual([{
      command: "devin",
      args: buildDevinArgv({ model: "swe-2-medium", task, exportPath }),
      cwd: join(work, "worktrees", artifactName),
      timeoutMs: DEFAULT_TIMEOUT_MS,
      shell: false,
    }]);
    const pr = execCalls.find((call) => call.command === "gh" && call.args[0] === "pr");
    expect(pr?.args).toContain("devin/CHEF-123-say-hi-touch-tmp-pwn");
    const bodyPath = pr?.args[pr.args.indexOf("--body-file") + 1] ?? "";
    const body = await readFile(bodyPath, "utf8");
    expect(body).toBe(buildPrBody({
      issue: "CHEF-123",
      task,
      modelId: "swe-2-medium",
      transcriptPath: exportPath,
    }));
    expect(body).toContain(task);
    expect(body).toContain("swe-2-medium");
    expect(body).toContain(exportPath);
    expect(outcome.results[0]?.url).toBe("https://github.com/example/repo/pull/7");
    expect(spawnCalls[0]?.args.some((arg) => arg.startsWith("--print="))).toBe(true);
    expect(spawnCalls[0]?.args).not.toContain("--cloud");
  });

  it("does not call devin when the model is lightning or the pilot date has passed", async () => {
    const { repo, work } = await tempDirs();
    const calls: string[] = [];
    const boom = async () => {
      calls.push("called");
      return { stdout: CATALOG, stderr: "", code: 0, timedOut: false };
    };
    const warnings: string[] = [];
    const lightning = await main(taskArgs(repo, "swe-2-high-lightning"), {
      env: enabledEnv(work),
      execFile: boom,
      spawnCommand: boom,
      log: () => { /* empty */ },
      warn: (message: string) => warnings.push(message),
    });
    expect(lightning).toBe(EXIT.USAGE);
    expect(warnings.join("\n")).toMatch(/lightning/);

    const expired = await main(taskArgs(repo, "swe-2-medium"), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-29T23:30:00.000Z"),
      execFile: boom,
      spawnCommand: boom,
      log: () => { /* empty */ },
      warn: (message: string) => warnings.push(message),
    });
    expect(expired).toBe(EXIT.USAGE);
    expect(warnings.join("\n")).toMatch(/2026-11-29/);
    expect(calls).toEqual([]);
  });

  it("rechecks the pilot cutoff immediately before starting Devin", async () => {
    const { repo, work } = await tempDirs();
    let currentTime = new Date("2026-11-29T10:00:00.000Z");
    let spawned = false;
    const outcome = await runWorker(taskArgs(repo), {
      env: enabledEnv(work),
      now: () => currentTime,
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
        if (args[0] === "worktree" && args[1] === "add") currentTime = new Date("2026-11-30T10:00:00.000Z");
        if (args[0] === "status") return { stdout: " M src/app.ts\n", stderr: "" };
        if (command === "gh") return { stdout: "https://github.com/example/repo/pull/13\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async () => {
        spawned = true;
        return { code: 0, signal: null, timedOut: false };
      },
    });
    expect(spawned).toBe(false);
    expect(outcome.results[0]?.message).toMatch(/through 2026-11-29/);
  });

  it("does not spawn devin when the listed catalog lacks the requested id", async () => {
    const { repo, work } = await tempDirs();
    let spawned = false;
    const outcome = await runWorker(taskArgs(repo, "swe-2-medium"), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        if (command === "devin") {
          return {
            stdout: JSON.stringify({ families: [{ variants: [{ model_uid: "swe-2-high" }] }] }),
            stderr: "",
          };
        }
        if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async () => {
        spawned = true;
        return { code: 0, signal: null, timedOut: false };
      },
    });
    expect(spawned).toBe(false);
    expect(outcome.exitCode).toBe(EXIT.USAGE);
    expect(outcome.results[0]?.message).toMatch(/not present in devin models list/);
  });

  it("stops on timeout, an empty diff, or a secret path, and redacts tokens from errors", async () => {
    const cases = [
      {
        name: "timeout",
        status: " M src/app.ts\n",
        spawn: { code: null, signal: "SIGTERM", timedOut: true },
        exitCode: EXIT.TIMEOUT,
        forbid: ["add", "pr"],
      },
      {
        name: "no changes",
        status: "",
        spawn: { code: 0, signal: null, timedOut: false },
        exitCode: EXIT.NO_CHANGES,
        forbid: ["add", "pr"],
      },
      {
        name: "secret",
        status: "?? .env\n",
        spawn: { code: 0, signal: null, timedOut: false },
        exitCode: EXIT.FAILED,
        forbid: ["add", "pr"],
      },
      {
        name: "renamed secret",
        status: "R  public.txt -> .env\n",
        spawn: { code: 0, signal: null, timedOut: false },
        exitCode: EXIT.FAILED,
        forbid: ["add", "pr"],
      },
      {
        name: "private key",
        status: "?? server.key\n",
        spawn: { code: 0, signal: null, timedOut: false },
        exitCode: EXIT.FAILED,
        forbid: ["add", "pr"],
      },
    ];
    for (const item of cases) {
      const { repo, work } = await tempDirs();
      const commands: string[] = [];
      const outcome = await runWorker(taskArgs(repo), {
        env: enabledEnv(work),
        now: () => new Date("2026-11-12T12:00:00.000Z"),
        execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
          const head = managedHead(command, args, options);
          if (head) return head;
          commands.push(args[0] ?? command);
          if (command === "devin") return { stdout: CATALOG, stderr: "" };
          if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
          if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
          if (args[0] === "status") return { stdout: item.status, stderr: "" };
          return { stdout: "", stderr: "" };
        },
        spawnCommand: async () => item.spawn,
      });
      expect(outcome.exitCode, item.name).toBe(item.exitCode);
      for (const forbidden of item.forbid) expect(commands, item.name).not.toContain(forbidden);
    }

    const fakeToken = ["ghp", "abcdefghijklmnopqrstuvwxyz"].join("_");
    const { repo, work } = await tempDirs();
    const outcome = await runWorker(taskArgs(repo), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
          return { stdout: `${COMMIT_SHA}\n`, stderr: "" };
        }
        if (args[0] === "status") return { stdout: " M src/app.ts\n", stderr: "" };
        if (args[0] === "push") {
          const error = new Error("push failed") as Error & { stderr?: string };
          error.stderr = `Authorization: Bearer ${fakeToken}`;
          throw error;
        }
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async () => ({ code: 0, signal: null, timedOut: false }),
    });
    expect(outcome.exitCode).toBe(EXIT.FAILED);
    expect(outcome.results[0]?.message).not.toContain(fakeToken);
    expect(outcome.results[0]?.message).toContain("[redacted]");
    expect(redactSecrets("token=sk-live-secret-value")).toBe("token=[redacted]");
    expect(combineExitCodes([EXIT.OK, EXIT.TIMEOUT, EXIT.USAGE])).toBe(EXIT.TIMEOUT);
  });

  it("checks both rename paths and recognizes private-key filenames", () => {
    const humanReadableRename = porcelainPaths("R  public.txt -> .env\n");
    const nulSeparatedRename = porcelainPaths("R  public.txt\0.env\0");
    expect(humanReadableRename.some(isSensitivePath)).toBe(true);
    expect(nulSeparatedRename.some(isSensitivePath)).toBe(true);
    expect(isSensitivePath("server.key")).toBe(true);
    expect(isSensitivePath(".envrc")).toBe(true);
    expect(isSensitivePath(".envrc.local")).toBe(true);
  });

  it("refuses a sensitive path added and removed in real Git history", async () => {
    const { root, repo, work } = await tempDirs();
    const origin = join(root, "origin.git");
    execFileSync("git", ["init", "--bare", "--initial-branch=main", origin], { encoding: "utf8" });
    execFileSync("git", ["init", "--initial-branch=main", repo], { encoding: "utf8" });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("config", "user.name", "Worker Test");
    git("config", "user.email", "worker-test@example.invalid");
    git("config", "commit.gpgsign", "false");
    await mkdir(join(repo, "src"), { recursive: true });
    await writeFile(join(repo, "src", "app.ts"), "export const value = 1;\n");
    git("add", "src/app.ts");
    git("commit", "-m", "test: create safe base");
    git("remote", "add", "origin", origin);
    git("push", "-u", "origin", "main");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    await writeFile(join(repo, ".env"), "not-a-real-secret\n");
    git("add", ".env");
    git("commit", "-m", "test: add sensitive path");
    await rm(join(repo, ".env"));
    git("add", "-u", "--", ".env");
    git("commit", "-m", "test: remove sensitive path");
    git("branch", "devin/CHEF-123-remove-env-history");

    const commands: string[][] = [];
    const outcome = await runWorker(taskArgs(repo, "swe-2-medium", "Remove env history"), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      execFile: async (command: string, args: string[], options: { cwd: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        commands.push([command, ...args]);
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        if (command === "git" && args[0] === "push") throw new Error("test blocks remote writes");
        if (command === "gh") throw new Error("test blocks GitHub writes");
        return defaultExecFile(command, args, options);
      },
      spawnCommand: async () => ({ code: 0, signal: null, timedOut: false }),
    });
    expect(outcome.exitCode).toBe(EXIT.FAILED);
    expect(outcome.results[0]?.message).toMatch(/likely secret file "\.env"/);
    expect(commands.some(([command, ...args]) => command === "git" && args[0] === "push")).toBe(false);
    expect(commands.some(([command]) => command === "gh")).toBe(false);

    await writeFile(join(repo, ".env"), "not-a-real-secret\n");
    git("add", ".env");
    git("commit", "-m", "test: add sensitive file to base");
    git("push", "origin", "main");
    git("branch", "devin/CHEF-124-rename-env");

    const renameCommands: string[][] = [];
    const renameOutcome = await runWorker(
      ["--issue", "CHEF-124", "--repo", repo, "--model", "swe-2-medium", "--task", "Rename env"],
      {
        env: enabledEnv(work),
        now: () => new Date("2026-11-12T12:00:00.000Z"),
        execFile: async (command: string, args: string[], options: { cwd: string }) => {
          const head = managedHead(command, args, options);
          if (head) return head;
          renameCommands.push([command, ...args]);
          if (command === "devin") return { stdout: CATALOG, stderr: "" };
          if (command === "git" && args[0] === "push") throw new Error("test blocks remote writes");
          if (command === "gh") throw new Error("test blocks GitHub writes");
          return defaultExecFile(command, args, options);
        },
        spawnCommand: async (_command: string, _args: string[], options: { cwd: string }) => {
          execFileSync("git", ["mv", ".env", "public.txt"], { cwd: options.cwd, encoding: "utf8" });
          return { code: 0, signal: null, timedOut: false };
        },
      },
    );
    expect(renameOutcome.exitCode).toBe(EXIT.FAILED);
    expect(renameOutcome.results[0]?.message).toMatch(/likely secret file "\.env"/);
    expect(renameCommands.some(([command, ...args]) => command === "git" && args[0] === "push")).toBe(false);
    expect(renameCommands.some(([command]) => command === "gh")).toBe(false);
  });

  it("refuses a sensitive path introduced only by merge history", async () => {
    const { repo, work } = await tempDirs();
    const commands: string[] = [];
    let logArgs: string[] = [];
    const outcome = await runWorker(taskArgs(repo), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        commands.push(args[0] ?? command);
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
        if (args[0] === "log") {
          logArgs = [...args];
          const mergeOnlyPaths = args.includes("--diff-merges=separate") ? ".env\n" : "";
          return { stdout: `${mergeOnlyPaths}src/app.ts\n`, stderr: "" };
        }
        if (args[0] === "status") return { stdout: " M src/app.ts\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async () => ({ code: 0, signal: null, timedOut: false }),
    });
    expect(outcome.exitCode).toBe(EXIT.FAILED);
    expect(outcome.results[0]?.message).toMatch(/likely secret file "\.env"/);
    expect(logArgs).toEqual([
      "log",
      "--diff-merges=separate",
      "--format=",
      "--name-only",
      "--no-renames",
      "origin/main..refs/heads/devin/CHEF-123-fix-the-race",
    ]);
    for (const forbidden of ["add", "commit", "push", "pr"]) {
      expect(commands, forbidden).not.toContain(forbidden);
    }
  });

  it("opens a pull request for work Devin already committed", async () => {
    const { repo, work } = await tempDirs();
    const calls: string[][] = [];
    const committedHead = "a".repeat(40);
    const outcome = await runWorker(taskArgs(repo), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        calls.push([command, ...args]);
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
          return { stdout: `${committedHead}\n`, stderr: "" };
        }
        if (args[0] === "diff" && args[1] === "--cached") return { stdout: "", stderr: "" };
        if (args[0] === "diff") return { stdout: "src/app.ts\n", stderr: "" };
        if (args[0] === "status") return { stdout: "", stderr: "" };
        if (command === "gh") return { stdout: "https://github.com/example/repo/pull/13\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async () => ({ code: 0, signal: null, timedOut: false }),
    });
    expect(outcome.exitCode).toBe(EXIT.OK);
    expect(calls.some(([command, ...args]) => command === "git" && args[0] === "commit")).toBe(false);
    const branch = taskPaths(work, { issue: "CHEF-123", task: "Fix the race" }, repo).branch;
    expect(calls.some((call) => (
      call[0] === "git"
      && call[1] === "push"
      && call[4] === `${committedHead}:refs/heads/${branch}`
    ))).toBe(true);
    expect(calls.some(([command, ...args]) => command === "gh" && args[0] === "pr" && args[1] === "create")).toBe(true);
  });

  it("refuses to push when Git returns an invalid branch head", async () => {
    const { repo, work } = await tempDirs();
    const calls: string[][] = [];
    const outcome = await runWorker(taskArgs(repo), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        calls.push([command, ...args]);
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
          return { stdout: "\n", stderr: "" };
        }
        if (args[0] === "diff" && args[1] === "--cached") return { stdout: "", stderr: "" };
        if (args[0] === "diff") return { stdout: "src/app.ts\n", stderr: "" };
        if (args[0] === "status") return { stdout: "", stderr: "" };
        if (command === "gh") return { stdout: "https://github.com/example/repo/pull/13\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async () => ({ code: 0, signal: null, timedOut: false }),
    });

    expect(outcome.exitCode).toBe(EXIT.FAILED);
    expect(outcome.results[0]?.message).toContain("branch head is not a valid Git commit ID");
    expect(calls.some(([command, ...args]) => command === "git" && args[0] === "push")).toBe(false);
    expect(calls.some(([command, ...args]) => command === "gh" && args[0] === "pr" && args[1] === "create")).toBe(false);
  });

  it("reports the pushed branch when the pull request body cannot be written", async () => {
    const { repo, work } = await tempDirs();
    const calls: string[][] = [];
    const branch = taskPaths(work, { issue: "CHEF-123", task: "Fix the race" }, repo).branch;
    const outcome = await runWorker(taskArgs(repo), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      writeFile: async (filePath: string, contents: string, options?: { mode?: number }) => {
        if (filePath.includes("/pr-bodies/")) {
          throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
        }
        return writeFile(filePath, contents, options);
      },
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        calls.push([command, ...args]);
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
          return { stdout: `${COMMIT_SHA}\n`, stderr: "" };
        }
        if (args[0] === "status") return { stdout: " M src/app.ts\n", stderr: "" };
        if (args[0] === "diff" && args[1] === "--cached") return { stdout: "src/app.ts\n", stderr: "" };
        if (args[0] === "diff") return { stdout: "src/app.ts\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async () => ({ code: 0, signal: null, timedOut: false }),
    });

    expect(outcome.exitCode).toBe(EXIT.FAILED);
    expect(outcome.results[0]?.pushedBranch).toBe(branch);
    expect(outcome.results[0]?.message).toContain(
      `Branch ${branch} was pushed; the pull request body could not be written.`,
    );
    expect(calls.some(([command, ...args]) => command === "git" && args[0] === "push")).toBe(true);
    expect(calls.some(([command, ...args]) => command === "gh" && args[0] === "pr" && args[1] === "create")).toBe(false);
  });

  it("refuses to publish when the session leaves the managed branch", async () => {
    for (const head of ["switched", "detached"] as const) {
      const { repo, work } = await tempDirs();
      const calls: string[][] = [];
      const outcome = await runWorker(taskArgs(repo), {
        env: enabledEnv(work),
        now: () => new Date("2026-11-12T12:00:00.000Z"),
        execFile: async (command: string, args: string[]) => {
          calls.push([command, ...args]);
          if (command === "git" && args[0] === "branch" && args[1] === "--show-current") {
            if (head === "detached") return { stdout: "", stderr: "" };
            return { stdout: "devin/other-branch\n", stderr: "" };
          }
          if (command === "devin") return { stdout: CATALOG, stderr: "" };
          if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
          if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
          if (args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
            return { stdout: `${COMMIT_SHA}\n`, stderr: "" };
          }
          if (args[0] === "status") return { stdout: " M src/app.ts\n", stderr: "" };
          if (args[0] === "diff") return { stdout: "src/app.ts\n", stderr: "" };
          if (command === "gh") return { stdout: "https://github.com/example/repo/pull/16\n", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        spawnCommand: async () => ({ code: 0, signal: null, timedOut: false }),
      });

      expect(outcome.exitCode, head).toBe(EXIT.FAILED);
      expect(outcome.results[0]?.message, head).toMatch(
        head === "detached"
          ? /left a detached HEAD checked out instead of refs\/heads\/devin\/CHEF-123-fix-the-race/
          : /left "refs\/heads\/devin\/other-branch" checked out instead of/,
      );
      expect(calls.some(([command, ...args]) => command === "git" && args[0] === "commit"), head).toBe(false);
      expect(calls.some(([command, ...args]) => command === "git" && args[0] === "push"), head).toBe(false);
      expect(calls.some(([command, ...args]) => command === "gh" && args[0] === "pr"), head).toBe(false);
      expect(calls).toContainEqual(["git", "fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
    }
  });

  it("refuses to publish a branch containing only an empty commit", async () => {
    const { repo, work } = await tempDirs();
    const calls: string[][] = [];
    const outcome = await runWorker(taskArgs(repo), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        calls.push([command, ...args]);
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
        if (args[0] === "diff") return { stdout: "", stderr: "" };
        if (args[0] === "status") return { stdout: "", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async () => ({ code: 0, signal: null, timedOut: false }),
    });
    expect(outcome.exitCode).toBe(EXIT.NO_CHANGES);
    expect(calls.some(([command, ...args]) => command === "git" && args[0] === "push")).toBe(false);
    expect(calls.some(([command, ...args]) => command === "gh" && args[0] === "pr" && args[1] === "create")).toBe(false);
  });

  it("cancels publishing when termination arrives during push", async () => {
    const { repo, work } = await tempDirs();
    const signalTarget = new EventEmitter();
    const calls: string[][] = [];
    const outcome = await runWorker(taskArgs(repo), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      signalTarget,
      execFile: async (
        command: string,
        args: string[],
        options: { signal?: AbortSignal; cwd?: string },
      ) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        calls.push([command, ...args]);
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
          return { stdout: `${COMMIT_SHA}\n`, stderr: "" };
        }
        if (args[0] === "status") return { stdout: " M src/app.ts\n", stderr: "" };
        if (args[0] === "diff" && args[1] === "--cached") return { stdout: "src/app.ts\n", stderr: "" };
        if (args[0] === "diff") return { stdout: "src/app.ts\n", stderr: "" };
        if (args[0] === "push") {
          return new Promise((_resolve, reject) => {
            const abort = () => {
              const error = new Error("push aborted");
              error.name = "AbortError";
              reject(error);
            };
            if (options.signal?.aborted) abort();
            else options.signal?.addEventListener("abort", abort, { once: true });
            signalTarget.emit("SIGTERM");
          });
        }
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async () => ({ code: 0, signal: null, timedOut: false }),
    });

    expect(outcome.exitCode).toBe(EXIT.FAILED);
    expect(outcome.results[0]?.message).toMatch(/stopping after SIGTERM/);
    expect(calls.some(([command, ...args]) => command === "gh" && args[0] === "pr" && args[1] === "create")).toBe(false);
  });

  it("reports a confirmed branch push if shutdown prevents PR creation", async () => {
    const { repo, work } = await tempDirs();
    const signalTarget = new EventEmitter();
    const calls: string[][] = [];
    const outcome = await runWorker(taskArgs(repo), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      signalTarget,
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        calls.push([command, ...args]);
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
          return { stdout: `${COMMIT_SHA}\n`, stderr: "" };
        }
        if (args[0] === "status") return { stdout: " M src/app.ts\n", stderr: "" };
        if (args[0] === "diff") return { stdout: "src/app.ts\n", stderr: "" };
        if (args[0] === "push") {
          signalTarget.emit("SIGTERM");
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async () => ({ code: 0, signal: null, timedOut: false }),
    });
    const branch = taskPaths(work, { issue: "CHEF-123", task: "Fix the race" }, repo).branch;

    expect(outcome.exitCode).toBe(EXIT.FAILED);
    expect(outcome.results[0]?.pushedBranch).toBe(branch);
    expect(outcome.results[0]?.message).toContain(`Branch ${branch} was pushed, but no pull request was opened.`);
    expect(calls.some(([command, ...args]) => command === "gh" && args[0] === "pr" && args[1] === "create")).toBe(false);
  });

  it("retains the pushed branch when PR creation and lock release fail", async () => {
    const { repo, work } = await tempDirs();
    const signalTarget = new EventEmitter();
    const calls: string[][] = [];
    const outcome = await runWorker(taskArgs(repo), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      signalTarget,
      acquireTaskLock: async (...args: Parameters<typeof acquireTaskLock>) => {
        const release = await acquireTaskLock(...args);
        return Object.assign(async () => {
          await release();
          throw new Error("simulated task lock release failure");
        }, {
          markProcessGroupStarting: release.markProcessGroupStarting,
          setProcessGroupId: release.setProcessGroupId,
        });
      },
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        calls.push([command, ...args]);
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
          return { stdout: `${COMMIT_SHA}\n`, stderr: "" };
        }
        if (args[0] === "status") return { stdout: " M src/app.ts\n", stderr: "" };
        if (args[0] === "diff" && args[1] === "--cached") return { stdout: "src/app.ts\n", stderr: "" };
        if (args[0] === "diff") return { stdout: "src/app.ts\n", stderr: "" };
        if (args[0] === "push") return { stdout: "", stderr: "" };
        if (command === "gh" && args[0] === "pr" && args[1] === "create") {
          signalTarget.emit("SIGTERM");
          const error = new Error("pull request creation interrupted");
          error.name = "AbortError";
          throw error;
        }
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async () => ({ code: 0, signal: null, timedOut: false }),
    });
    const branch = taskPaths(work, { issue: "CHEF-123", task: "Fix the race" }, repo).branch;

    expect(outcome.exitCode).toBe(EXIT.FAILED);
    expect(outcome.results[0]?.pushedBranch).toBe(branch);
    expect(outcome.results[0]?.message).toContain(`Branch ${branch} was pushed; check whether a pull request was opened before retrying.`);
    expect(outcome.results[0]?.message).toContain("Task lock release failed: simulated task lock release failure.");
    expect(calls.some(([command, ...args]) => command === "gh" && args[0] === "pr" && args[1] === "create")).toBe(true);
  });

  it("reports an uncertain branch if shutdown interrupts git push", async () => {
    const { repo, work } = await tempDirs();
    const signalTarget = new EventEmitter();
    const calls: string[][] = [];
    const outcome = await runWorker(taskArgs(repo), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      signalTarget,
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        calls.push([command, ...args]);
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
          return { stdout: `${COMMIT_SHA}\n`, stderr: "" };
        }
        if (args[0] === "status") return { stdout: " M src/app.ts\n", stderr: "" };
        if (args[0] === "diff" && args[1] === "--cached") return { stdout: "src/app.ts\n", stderr: "" };
        if (args[0] === "diff") return { stdout: "src/app.ts\n", stderr: "" };
        if (args[0] === "push") {
          signalTarget.emit("SIGTERM");
          const error = new Error("push interrupted");
          error.name = "AbortError";
          throw error;
        }
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async () => ({ code: 0, signal: null, timedOut: false }),
    });
    const branch = taskPaths(work, { issue: "CHEF-123", task: "Fix the race" }, repo).branch;

    expect(outcome.exitCode).toBe(EXIT.FAILED);
    expect(outcome.results[0]?.pushedBranch).toBe(branch);
    expect(outcome.results[0]?.message).toContain(
      `Push outcome for branch ${branch} is unknown; check the remote branch before retrying.`,
    );
    expect(calls.some(([command, ...args]) => command === "gh" && args[0] === "pr" && args[1] === "create")).toBe(false);
  });

  it("returns the opened PR if lane cleanup fails", async () => {
    const { repo, work } = await tempDirs();
    const outcome = await runWorker(taskArgs(repo), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      acquireLane: async () => ({
        slot: 0,
        release: async () => {
          throw new Error("simulated lane cleanup failure");
        },
      }),
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
          return { stdout: `${COMMIT_SHA}\n`, stderr: "" };
        }
        if (args[0] === "status") return { stdout: " M src/app.ts\n", stderr: "" };
        if (args[0] === "diff" && args[1] === "--cached") return { stdout: "src/app.ts\n", stderr: "" };
        if (args[0] === "diff") return { stdout: "src/app.ts\n", stderr: "" };
        if (command === "gh") return { stdout: "https://github.com/example/repo/pull/14\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async () => ({ code: 0, signal: null, timedOut: false }),
    });

    expect(outcome.exitCode).toBe(EXIT.FAILED);
    expect(outcome.results[0]?.url).toBe("https://github.com/example/repo/pull/14");
    expect(outcome.results[0]?.message).toMatch(/Pull request .* was opened.*Lane release failed/);
  });

  it("preserves the opened PR URL if task-lock cleanup fails", async () => {
    const { repo, work } = await tempDirs();
    const branch = "devin/CHEF-123-fix-the-race";
    const taskLockId = createHash("sha256").update(`${repo}\0${branch}`).digest("hex");
    const taskLock = join(work, "task-locks", `${taskLockId}.json`);
    const url = "https://github.com/example/repo/pull/15";

    const outcome = await runWorker(taskArgs(repo), {
      env: enabledEnv(work),
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
        const head = managedHead(command, args, options);
        if (head) return head;
        if (command === "devin") return { stdout: CATALOG, stderr: "" };
        if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
        if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
          return { stdout: `${COMMIT_SHA}\n`, stderr: "" };
        }
        if (args[0] === "status") return { stdout: " M src/app.ts\n", stderr: "" };
        if (args[0] === "diff" && args[1] === "--cached") return { stdout: "src/app.ts\n", stderr: "" };
        if (args[0] === "diff") return { stdout: "src/app.ts\n", stderr: "" };
        if (command === "gh") {
          await writeFile(taskLock, "{invalid-json");
          return { stdout: `${url}\n`, stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      spawnCommand: async () => ({ code: 0, signal: null, timedOut: false }),
    });

    expect(outcome.exitCode).toBe(EXIT.FAILED);
    expect(outcome.results[0]?.url).toBe(url);
    expect(outcome.results[0]?.message).toContain(`Pull request ${url} was opened`);
    expect(outcome.results[0]?.message).toMatch(/Task lock release failed/);
  });

  it("reuses its own leftover worktree on a retry and refuses a foreign one", async () => {
    const { root, repo, work } = await tempDirs();
    const repoIdentity = createHash("sha256").update(repo).digest("hex");
    const worktreePath = join(work, "worktrees", `${repoIdentity}-CHEF-123-fix-the-race`);
    const otherRepo = await realpath(await mkdir(join(root, "other-repo")).then(() => join(root, "other-repo")));
    await Promise.all([mkdir(join(repo, ".git")), mkdir(join(otherRepo, ".git"))]);
    await mkdir(worktreePath, { recursive: true });

    async function attempt(headBranch: string, worktreeRepo = repo) {
      const commands: string[][] = [];
      const outcome = await runWorker(taskArgs(repo), {
        env: enabledEnv(work),
        now: () => new Date("2026-11-12T12:00:00.000Z"),
        execFile: async (command: string, args: string[], options: { cwd: string }) => {
          const head = managedHead(command, args, options);
          if (head) return head;
          commands.push([command, ...args]);
          if (command === "devin") return { stdout: CATALOG, stderr: "" };
          if (args.includes("--show-toplevel")) {
            return { stdout: `${options.cwd === worktreePath ? worktreePath : repo}\n`, stderr: "" };
          }
          if (args[0] === "rev-parse" && args[1] === "--git-common-dir") {
            const gitRoot = options.cwd === worktreePath ? worktreeRepo : repo;
            return { stdout: `${gitRoot}/.git\n`, stderr: "" };
          }
          if (args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
            return { stdout: `${COMMIT_SHA}\n`, stderr: "" };
          }
          if (args[0] === "symbolic-ref" && args.includes("refs/remotes/origin/HEAD")) return { stdout: "refs/remotes/origin/main\n", stderr: "" };
          if (args[0] === "rev-parse" && args.includes("HEAD")) return { stdout: `${headBranch}\n`, stderr: "" };
          if (args[0] === "status") return { stdout: " M src/app.ts\n", stderr: "" };
          if (command === "gh") return { stdout: "https://github.com/example/repo/pull/13\n", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        spawnCommand: async () => ({ code: 0, signal: null, timedOut: false }),
      });
      return { outcome, commands };
    }

    const reused = await attempt("devin/CHEF-123-fix-the-race");
    expect(reused.outcome.exitCode).toBe(EXIT.OK);
    expect(reused.commands.filter((call) => call[1] === "worktree" && call[2] === "add")).toEqual([]);

    const foreign = await attempt("devin/other-issue-other-slug");
    expect(foreign.outcome.exitCode).toBe(EXIT.FAILED);
    expect(foreign.outcome.results[0]?.message).toMatch(/not checked out on devin\/CHEF-123-fix-the-race/);

    const wrongRepository = await attempt("devin/CHEF-123-fix-the-race", otherRepo);
    expect(wrongRepository.outcome.exitCode).toBe(EXIT.FAILED);
    expect(wrongRepository.outcome.results[0]?.message).toMatch(/belongs to a different repository/);
  });

});

describe("local CLI only", () => {
  it("refuses cloud flags, an API key, and remote routes without starting devin", async () => {
    const secret = "super-secret-key-value";
    expect(() => assertNoCloudRoute({ DEVIN_API_KEY: secret })).toThrow(/DEVIN_API_KEY/);
    expect(() => assertNoCloudRoute({ DEVIN_API_KEY: secret })).not.toThrow(expect.stringContaining(secret));
    expect(() => assertNoCloudRoute({ DEVIN_WORKER_ROUTE: "cloud" })).toThrow(/cloud\/remote/);
    expect(() => assertNoCloudRoute({ COMPOSIO_DEVIN_MCP: "1" })).toThrow(/COMPOSIO_DEVIN_MCP/);
    expect(() => assertLocalCliArgv(["--cloud", "--print=fix tests"])).toThrow(/--cloud/);
    expect(() => assertLocalCliArgv(["cloud", "drs", "whoami"])).toThrow(/headless -p/);
    expect(() => assertLocalCliArgv(["--model", "swe-2-medium", "--print=mention api.devin.ai in the notes", "--sandbox", "--export", "/tmp/out.json"])).not.toThrow();

    const { repo, work } = await tempDirs();
    const calls: string[] = [];
    const boom = async () => {
      calls.push("called");
      return { stdout: CATALOG, stderr: "", code: 0, timedOut: false };
    };
    const warnings: string[] = [];
    const code = await main([...taskArgs(repo), "--cloud"], {
      env: enabledEnv(work),
      execFile: boom,
      spawnCommand: boom,
      log: () => { /* empty */ },
      warn: (message: string) => warnings.push(message),
    });
    expect(code).toBe(EXIT.USAGE);
    expect(warnings.join("\n")).toMatch(/--cloud/);
    expect(warnings.join("\n")).not.toContain(secret);

    const keyed = await main(taskArgs(repo), {
      env: { ...enabledEnv(work), DEVIN_API_KEY: secret, DEVIN_API_URL: "https://api.devin.ai" },
      now: () => new Date("2026-11-12T12:00:00.000Z"),
      execFile: boom,
      spawnCommand: boom,
      log: () => { /* empty */ },
      warn: (message: string) => warnings.push(message),
    });
    expect(keyed).toBe(EXIT.USAGE);
    expect(warnings.join("\n")).toMatch(/DEVIN_API_KEY/);
    expect(warnings.join("\n")).toMatch(/DEVIN_API_URL/);
    expect(warnings.join("\n")).not.toContain(secret);
    expect(warnings.join("\n")).not.toContain("https://api.devin.ai");
    expect(calls).toEqual([]);
  });

  it("runs the local CLI route and a herdr-core lane on the same headless argv", async () => {
    const logs: string[] = [];
    const seenEnv: Record<string, string | undefined>[] = [];
    async function run(routeEnv: Record<string, string>) {
      const { repo, work } = await tempDirs();
      const spawnArgs: string[][] = [];
      const outcome = await runWorker(taskArgs(repo), {
        env: { ...enabledEnv(work), ...routeEnv },
        now: () => new Date("2026-11-12T12:00:00.000Z"),
        log: (line: string) => logs.push(line),
        execFile: async (command: string, args: string[], options?: { cwd?: string }) => {
          const head = managedHead(command, args, options);
          if (head) return head;
          if (command === "devin") return { stdout: CATALOG, stderr: "" };
          if (args.includes("--show-toplevel")) return { stdout: `${repo}\n`, stderr: "" };
          if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "" };
          if (args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
            return { stdout: `${COMMIT_SHA}\n`, stderr: "" };
          }
          if (args[0] === "status") return { stdout: " M src/app.ts\n", stderr: "" };
          if (command === "gh") return { stdout: "https://github.com/example/repo/pull/9\n", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        spawnCommand: async (_command: string, args: string[], options: { env?: Record<string, string | undefined> }) => {
          spawnArgs.push([...args]);
          seenEnv.push(options.env ?? {});
          return { code: 0, signal: null, timedOut: false };
        },
      });
      return { outcome, spawnArgs };
    }

    const cli = await run({});
    expect(cli.outcome.route).toBe(LOCAL_CLI_ROUTE);
    expect(cli.outcome.exitCode).toBe(EXIT.OK);
    expect(cli.spawnArgs[0]?.some((arg) => arg.startsWith("--print="))).toBe(true);
    expect(cli.spawnArgs[0]).not.toContain("--cloud");
    expect(logs).toContain(routeLogLine(LOCAL_CLI_ROUTE));

    const herdr = await run({ DEVIN_WORKER_ROUTE: HERDR_CORE_LANE_ROUTE, HERDR_LANE: "lane-1" });
    expect(herdr.outcome.route).toBe(HERDR_CORE_LANE_ROUTE);
    expect(resolveExecutionRoute({ HERDR_CORE: "1" })).toBe(HERDR_CORE_LANE_ROUTE);
    expect(herdr.spawnArgs[0]?.slice(0, -1)).toEqual(cli.spawnArgs[0]?.slice(0, -1));
    expect(herdr.spawnArgs[0]?.slice(0, 2)).toEqual(["--model", "swe-2-medium"]);
    expect(herdr.spawnArgs[0]?.some((arg) => arg.startsWith("--print="))).toBe(true);
    expect(herdr.spawnArgs[0]).not.toContain("--cloud");
    expect(logs).toContain(routeLogLine(HERDR_CORE_LANE_ROUTE));
    for (const env of seenEnv) {
      expect(env.DEVIN_API_KEY).toBeUndefined();
      expect(env.DEVIN_API_URL).toBeUndefined();
    }
  });
});
