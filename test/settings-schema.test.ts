import { describe, expect, it, vi } from "vitest";
import type { SettingsUiDeps } from "../src/ui/settings-schema.js";
import { buildSettingEntries } from "../src/ui/settings-schema.js";

function roleEntry(id: "bossModel" | "workerModel" | "validatorModel") {
  const entry = buildSettingEntries({
    openCoordination: vi.fn(async () => {}),
    openCompression: vi.fn(async () => {}),
  }).find((candidate) => candidate.id === id);
  if (!entry) throw new Error(`missing settings entry ${id}`);
  return entry;
}

function deps() {
  return {
    notifyApplied: vi.fn(),
    modelOverrides: {},
  } as unknown as SettingsUiDeps;
}

function inputCtx(value: string) {
  return {
    ui: {
      input: vi.fn(async () => value),
      notify: vi.fn(),
    },
  };
}

describe("role model settings entries", () => {
  it("trims whitespace before validating and storing a role model", async () => {
    const ctx = inputCtx("  google/gemini-4-hydrogen  ");
    const settingsDeps = deps();

    await roleEntry("workerModel").edit(ctx as never, settingsDeps);

    expect(settingsDeps.notifyApplied).toHaveBeenCalledWith(
      ctx,
      "Worker model set to google/gemini-4-hydrogen",
      { workerModel: "google/gemini-4-hydrogen" },
    );
  });

  it("describes default as clearing only the project override", async () => {
    const ctx = inputCtx("default");
    const settingsDeps = deps();

    await roleEntry("workerModel").edit(ctx as never, settingsDeps);

    expect(settingsDeps.notifyApplied).toHaveBeenCalledWith(
      ctx,
      "Worker model project override cleared; any global default still applies",
      { workerModel: undefined },
    );
  });

  it("rejects a role model without provider/modelId", async () => {
    const ctx = inputCtx("gemini-4-hydrogen");
    const settingsDeps = deps();

    await roleEntry("workerModel").edit(ctx as never, settingsDeps);

    expect(ctx.ui.notify).toHaveBeenCalledWith("Enter provider/modelId, inherit, or default.", "warning");
    expect(settingsDeps.notifyApplied).not.toHaveBeenCalled();
  });

  it("stores inherit as an explicit role model fallback", async () => {
    const ctx = inputCtx("inherit");
    const settingsDeps = deps();

    await roleEntry("workerModel").edit(ctx as never, settingsDeps);

    expect(settingsDeps.notifyApplied).toHaveBeenCalledWith(
      ctx,
      "Worker model set to inherit",
      { workerModel: "inherit" },
    );
  });
});
