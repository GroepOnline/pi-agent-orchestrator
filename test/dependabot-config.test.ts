import fs from "node:fs";
import { describe, expect, it } from "vitest";

describe("dependabot configuration", () => {
  it("is absent or declares at least one update target", () => {
    const path = ".github/dependabot.yml";
    if (!fs.existsSync(path)) {
      expect(fs.existsSync(path)).toBe(false);
      return;
    }

    expect(fs.readFileSync(path, "utf8")).not.toMatch(/updates:\s*\[\s*\]/);
  });
});
