import { describe, expect, it } from "vitest";
import packageJson from "../showcase/remotion/package.json";
import lockfile from "../showcase/remotion/package-lock.json";

const version = packageJson.dependencies.remotion;
const names = ["@remotion/cli", "@remotion/google-fonts", "remotion"] as const;

describe("remotion showcase package alignment", () => {
  it("keeps lockstep Remotion packages on the same exact version", () => {
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    for (const name of names) {
      expect(packageJson.dependencies[name], name).toBe(version);
    }
  });

  it("keeps all resolved Remotion packages and the root lockfile pins aligned", () => {
    for (const name of names) {
      expect(lockfile.packages[""].dependencies[name], name).toBe(version);
    }
    const entries = Object.entries(lockfile.packages).filter(([path]) =>
      /(?:^|\/)node_modules\/(?:@remotion\/[^/]+|remotion)$/.test(path),
    );
    for (const name of names) {
      expect(entries.some(([path]) => path === `node_modules/${name}`), name).toBe(true);
    }
    for (const [path, entry] of entries) {
      expect(entry.version, path).toBe(version);
    }
  });
});
