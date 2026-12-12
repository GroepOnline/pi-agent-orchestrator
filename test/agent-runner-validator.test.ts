import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type {
  ResumeAgentFn,
  RunAgentFn,
  ValidationDeps,
} from "../src/agent-runner-validator.js";
import { resolveValidatorModel, runAdversarialValidation } from "../src/agent-runner-validator.js";
import { registerAgents } from "../src/agent-types.js";
import type { AgentConfig } from "../src/types.js";

// Structurally complete AgentConfig fixture: the return-type annotation makes
// the compiler enforce every required field (no `as`/`as unknown` cast), so the
// test keeps working as a sentinel when AgentConfig evolves.
function makeConfig(
  validators: { agentId: string; criteria: readonly string[] }[],
): AgentConfig {
  return {
    name: "main",
    displayName: "Main Agent",
    description: "does the work",
    systemPrompt: "be helpful",
    promptMode: "append",
    extensions: false,
    skills: false,
    builtinToolNames: ["bash"],
    validators,
  };
}

function passDeps(overrides: Partial<ValidationDeps> = {}): ValidationDeps {
  return {
    pi: {} as ValidationDeps["pi"],
    runAgent: vi.fn<RunAgentFn>(async () => ({ responseText: "" })),
    resumeAgent: vi.fn<ResumeAgentFn>(async () => "fixed output"),
    ...overrides,
  };
}

// These are passed straight through to the injected runAgent/resumeAgent fakes
// and never dereferenced, so an empty object typed against the real platform
// shapes is honest (no `as any`; see AGENTS.md rule #8).
const session = {} as unknown as AgentSession;
const ctx = {} as unknown as ExtensionContext;

const FENCE = "```";

function passJson(): string {
  return `${FENCE}json\n${JSON.stringify({ overallPassed: true, summary: "good" })}\n${FENCE}`;
}

function failJson(): string {
  return `${FENCE}json\n${JSON.stringify({ overallPassed: false, summary: "nope" })}\n${FENCE}`;
}

describe("runAdversarialValidation", () => {
  it("skips validation when no validators are configured", async () => {
    const runAgent = vi.fn<RunAgentFn>();
    const out = await runAdversarialValidation(
      session,
      ctx,
      "original",
      makeConfig([]),
      "agent-1",
      passDeps({ runAgent }),
    );
    expect(runAgent).not.toHaveBeenCalled();
    expect(out.responseText).toBe("original");
    expect(out.validated).toBeUndefined();
    expect(out.validationResults).toBeUndefined();
  });

  it("returns the text unchanged and validated=true when all validators pass", async () => {
    const runAgent = vi.fn<RunAgentFn>(async () => ({ responseText: passJson() }));
    const resumeAgent = vi.fn<ResumeAgentFn>();
    const out = await runAdversarialValidation(
      session,
      ctx,
      "original",
      makeConfig([{ agentId: "v1", criteria: ["is correct"] }]),
      "agent-1",
      passDeps({ runAgent, resumeAgent }),
    );
    expect(out.validated).toBe(true);
    expect(out.responseText).toBe("original");
    expect(resumeAgent).not.toHaveBeenCalled();
    expect(out.validationResults?.every((r) => r.passed)).toBe(true);
  });

  it("self-heals via resumeAgent when a validator fails, then re-validates the fixed text", async () => {
    let call = 0;
    const validatorPrompts: string[] = [];
    const runAgent = vi.fn<RunAgentFn>(async (_ctx, _type, prompt) => {
      call++;
      validatorPrompts.push(prompt);
      return { responseText: call === 1 ? failJson() : passJson() };
    });
    const resumeAgent = vi.fn<ResumeAgentFn>(async () => "self-healed response");
    const onValidationComplete = vi.fn();
    const out = await runAdversarialValidation(
      session,
      ctx,
      "original",
      makeConfig([{ agentId: "v1", criteria: ["is correct"] }]),
      "agent-1",
      passDeps({ runAgent, resumeAgent, onValidationComplete }),
    );
    expect(resumeAgent).toHaveBeenCalledTimes(1);
    // Validators must run again after the self-heal, not short-circuit.
    expect(runAgent).toHaveBeenCalledTimes(2);
    // The first round validates the original text; the second round validates
    // the resumed output, proving the loop re-checks the fixed response rather
    // than re-checking the original or trusting resumeAgent blindly.
    expect(validatorPrompts[0]).toContain("original");
    expect(validatorPrompts[1]).toContain("self-healed response");
    expect(out.responseText).toBe("self-healed response");
    expect(out.validated).toBe(true);
    expect(onValidationComplete).toHaveBeenCalled();
  });

  it("stops after VALIDATION_MAX_RETRIES and keeps the last text when still failing", async () => {
    const validatorPrompts: string[] = [];
    const runAgent = vi.fn<RunAgentFn>(async (_ctx, _type, prompt) => {
      validatorPrompts.push(prompt);
      return { responseText: failJson() };
    });
    const resumeAgent = vi.fn<ResumeAgentFn>(async () => "attempt output");
    const out = await runAdversarialValidation(
      session,
      ctx,
      "original",
      makeConfig([{ agentId: "v1", criteria: ["is correct"] }]),
      "agent-1",
      passDeps({ runAgent, resumeAgent }),
    );
    // 1 initial round + 2 retries = 3 validation rounds, 2 resume calls (VALIDATION_MAX_RETRIES = 2)
    expect(resumeAgent).toHaveBeenCalledTimes(2);
    expect(runAgent).toHaveBeenCalledTimes(3);
    // Each retry re-validates the resumed text, not the original.
    expect(validatorPrompts[0]).toContain("original");
    expect(validatorPrompts[1]).toContain("attempt output");
    expect(validatorPrompts[2]).toContain("attempt output");
    expect(out.validated).toBe(false);
    expect(out.responseText).toBe("attempt output");
  });

  it("treats a validator error as a failure and keeps retrying", async () => {
    const runAgent = vi.fn<RunAgentFn>(async () => {
      throw new Error("validator crashed");
    });
    const resumeAgent = vi.fn<ResumeAgentFn>(async () => "recovered");
    const out = await runAdversarialValidation(
      session,
      ctx,
      "original",
      makeConfig([{ agentId: "v1", criteria: ["is correct"] }]),
      "agent-1",
      passDeps({ runAgent, resumeAgent }),
    );
    expect(out.validated).toBe(false);
    expect(resumeAgent).toHaveBeenCalledTimes(2);
  });

  it("stops the retry loop if resumeAgent throws", async () => {
    const runAgent = vi.fn<RunAgentFn>(async () => ({ responseText: failJson() }));
    const resumeAgent = vi.fn<ResumeAgentFn>(async () => {
      throw new Error("resume failed");
    });
    const onValidationComplete = vi.fn();
    const out = await runAdversarialValidation(
      session,
      ctx,
      "original",
      makeConfig([{ agentId: "v1", criteria: ["is correct"] }]),
      "agent-1",
      passDeps({ runAgent, resumeAgent, onValidationComplete }),
    );
    expect(resumeAgent).toHaveBeenCalledTimes(1);
    expect(onValidationComplete).toHaveBeenCalled();
    expect(out.validated).toBe(false);
  });


  it("runs validators in the worker checkout with a strict read-only tool floor", async () => {
    const runAgent = vi.fn<RunAgentFn>(async () => ({ responseText: passJson() }));
    await runAdversarialValidation(
      session,
      ctx,
      "original",
      makeConfig([{ agentId: "v1", criteria: ["is correct"] }]),
      "agent-1",
      passDeps({ runAgent, cwd: "/tmp/pi-worker-worktree" }),
    );

    const options = runAgent.mock.calls[0][3];
    expect(options.cwd).toBe("/tmp/pi-worker-worktree");
    expect(options.parentConfig).toEqual({
      builtinToolNames: ["read", "grep"],
      extensions: false,
      skills: false,
    });
  });

  it("fails closed without executing a disabled validator profile", async () => {
    registerAgents(new Map([["DisabledValidator", {
      name: "DisabledValidator",
      description: "disabled validator",
      systemPrompt: "validate",
      promptMode: "replace",
      extensions: false,
      skills: false,
      enabled: false,
    }]]));
    try {
      const runAgent = vi.fn<RunAgentFn>(async () => ({ responseText: passJson() }));
      const resumeAgent = vi.fn<ResumeAgentFn>(async () => "revised");
      const out = await runAdversarialValidation(
        session,
        ctx,
        "original",
        makeConfig([{ agentId: "DisabledValidator", criteria: ["is correct"] }]),
        "agent-1",
        passDeps({ runAgent, resumeAgent }),
      );

      expect(runAgent).not.toHaveBeenCalled();
      expect(resumeAgent).not.toHaveBeenCalled();
      expect(out.validated).toBe(false);
      expect(out.validationResults?.[0]).toMatchObject({
        agentId: "DisabledValidator",
        passed: false,
      });
      expect(out.validationResults?.[0].summary).toMatch(/disabled/i);
    } finally {
      registerAgents(new Map());
    }
  });

  it("still repairs enabled-validator failures when another validator is disabled", async () => {
    registerAgents(new Map([["DisabledValidator", {
      name: "DisabledValidator",
      description: "disabled validator",
      systemPrompt: "validate",
      promptMode: "replace",
      extensions: false,
      skills: false,
      enabled: false,
    }]]));
    try {
      let enabledCalls = 0;
      const runAgent = vi.fn<RunAgentFn>(async (_ctx, agentId) => {
        expect(agentId).toBe("EnabledValidator");
        enabledCalls++;
        return { responseText: enabledCalls === 1 ? failJson() : passJson() };
      });
      const resumeAgent = vi.fn<ResumeAgentFn>(async () => "repaired output");
      const out = await runAdversarialValidation(
        session,
        ctx,
        "original",
        makeConfig([
          { agentId: "EnabledValidator", criteria: ["is correct"] },
          { agentId: "DisabledValidator", criteria: ["is reviewable"] },
        ]),
        "agent-1",
        passDeps({ runAgent, resumeAgent }),
      );

      expect(resumeAgent).toHaveBeenCalledTimes(1);
      expect(runAgent).toHaveBeenCalledTimes(2);
      expect(out.responseText).toBe("repaired output");
      const repairPrompt = resumeAgent.mock.calls[0][1];
      expect(repairPrompt).toContain("EnabledValidator");
      expect(repairPrompt).not.toContain("DisabledValidator");
      expect(repairPrompt).not.toContain("is reviewable");
      expect(out.validated).toBe(false);
      expect(out.validationResults?.find((result) => result.agentId === "DisabledValidator")?.passed).toBe(false);
    } finally {
      registerAgents(new Map());
    }
  });

  it("dispatches validation:start and validation:end hooks", async () => {
    const hooks = {
      dispatch: vi.fn(async () => {}),
    };
    const runAgent = vi.fn<RunAgentFn>(async () => ({ responseText: passJson() }));
    await runAdversarialValidation(
      session,
      ctx,
      "original",
      makeConfig([{ agentId: "v1", criteria: ["is correct"] }]),
      "agent-1",
      // Only `dispatch` is exercised; cast the partial stub to the real registry
      // type (HookRegistry has many unrelated methods not needed here).
      passDeps({ runAgent, hooks: hooks as unknown as ValidationDeps["hooks"] }),
    );
    const dispatched = hooks.dispatch.mock.calls.map((c) => c[0]);
    expect(dispatched).toContain("validation:start");
    expect(dispatched).toContain("validation:end");
  });

  it("runs all configured validators concurrently (fan-out, not sequential)", async () => {
    const validatorCount = 3;
    let inFlight = 0;
    let maxInFlight = 0;
    let started = 0;
    let openGate!: () => void;
    // Resolves once every validator has entered runAgent.
    const allStarted = new Promise<void>((resolve) => {
      openGate = resolve;
    });

    const runAgent = vi.fn<RunAgentFn>(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (++started === validatorCount) openGate();
      // Block until every validator has started. Concurrent fan-out opens the
      // gate immediately; a sequential loop never would, so bound the wait to
      // keep a regression fast (it fails on maxInFlight, not by hanging).
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        allStarted,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 1000);
        }),
      ]);
      if (timer) clearTimeout(timer);
      inFlight--;
      return { responseText: passJson() };
    });

    await runAdversarialValidation(
      session,
      ctx,
      "original",
      makeConfig([
        { agentId: "v1", criteria: ["a"] },
        { agentId: "v2", criteria: ["b"] },
        { agentId: "v3", criteria: ["c"] },
      ]),
      "agent-1",
      passDeps({ runAgent }),
    );

    expect(runAgent).toHaveBeenCalledTimes(validatorCount);
    // All three validators were in flight simultaneously, proof of the
    // Promise.all fan-out rather than a sequential await loop (which would
    // cap maxInFlight at 1).
    expect(maxInFlight).toBe(validatorCount);
  });

  it("uses deps.validatorModel instead of deps.model when configured", async () => {
    const workerModel = { provider: "google", id: "gemini-4-hydrogen" } as unknown as Model<Api>;
    const neonModel = { provider: "google", id: "gemini-4-neon" } as unknown as Model<Api>;
    const runAgent = vi.fn<RunAgentFn>(async () => ({ responseText: passJson() }));

    await runAdversarialValidation(
      session,
      ctx,
      "original",
      makeConfig([{ agentId: "v1", criteria: ["is correct"] }]),
      "agent-1",
      passDeps({ runAgent, model: workerModel, validatorModel: neonModel }),
    );

    expect(runAgent).toHaveBeenCalledTimes(1);
    expect(runAgent.mock.calls[0][3].model).toBe(neonModel);
  });

  it("resolves validatorModelSetting via ctx.modelRegistry instead of sharing deps.model", async () => {
    const workerModel = { provider: "google", id: "gemini-4-hydrogen" } as unknown as Model<Api>;
    const neonModel = { provider: "google", id: "gemini-4-neon" } as unknown as Model<Api>;
    const find = vi.fn((provider: string, modelId: string) =>
      provider === "google" && modelId === "gemini-4-neon" ? neonModel : undefined,
    );
    const ctxWithRegistry = {
      modelRegistry: { find },
    } as unknown as ExtensionContext;
    const runAgent = vi.fn<RunAgentFn>(async () => ({ responseText: passJson() }));

    await runAdversarialValidation(
      session,
      ctxWithRegistry,
      "original",
      makeConfig([{ agentId: "v1", criteria: ["is correct"] }]),
      "agent-1",
      passDeps({
        runAgent,
        model: workerModel,
        validatorModelSetting: "google/gemini-4-neon",
      }),
    );

    expect(find).toHaveBeenCalledWith("google", "gemini-4-neon");
    expect(runAgent.mock.calls[0][3].model).toBe(neonModel);
  });

  it("falls back to deps.model when validatorModelSetting is missing from the registry", () => {
    const workerModel = { provider: "google", id: "gemini-4-hydrogen" } as unknown as Model<Api>;
    const ctxWithEmptyRegistry = {
      modelRegistry: { find: () => undefined, getAvailable: () => [] },
    } as unknown as ExtensionContext;

    expect(
      resolveValidatorModel(ctxWithEmptyRegistry, {
        model: workerModel,
        validatorModelSetting: "google/gemini-4-neon",
      }),
    ).toBe(workerModel);
  });


  it("notifies once per context for each unavailable validator model", () => {
    const workerModel = { provider: "google", id: "gemini-4-hydrogen" } as unknown as Model<Api>;
    const notify = vi.fn();
    const ctxWithUi = {
      hasUI: true,
      ui: { notify },
      modelRegistry: { find: () => undefined, getAvailable: () => [] },
    } as unknown as ExtensionContext;
    const deps = {
      model: workerModel,
      validatorModelSetting: "google/missing-validator",
    };

    expect(resolveValidatorModel(ctxWithUi, deps)).toBe(workerModel);
    expect(resolveValidatorModel(ctxWithUi, deps)).toBe(workerModel);
    expect(notify).toHaveBeenCalledTimes(1);

    resolveValidatorModel(ctxWithUi, { ...deps, validatorModelSetting: "google/other-missing" });
    expect(notify).toHaveBeenCalledTimes(2);

    const otherCtx = {
      hasUI: true,
      ui: { notify },
      modelRegistry: { find: () => undefined, getAvailable: () => [] },
    } as unknown as ExtensionContext;
    resolveValidatorModel(otherCtx, deps);
    expect(notify).toHaveBeenCalledTimes(3);
  });

  it("falls back to deps.model when the registry hit is not available", () => {
    const workerModel = { provider: "google", id: "gemini-4-hydrogen" } as unknown as Model<Api>;
    const neonModel = { provider: "google", id: "gemini-4-neon" } as unknown as Model<Api>;
    const ctxWithUnavailableRegistryHit = {
      modelRegistry: { find: () => neonModel, getAvailable: () => [] },
    } as unknown as ExtensionContext;

    expect(
      resolveValidatorModel(ctxWithUnavailableRegistryHit, {
        model: workerModel,
        validatorModelSetting: "google/gemini-4-neon",
      }),
    ).toBe(workerModel);
  });
});
