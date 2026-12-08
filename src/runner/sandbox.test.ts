import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FLEET_AXI_VERSION } from "../axi/shims.ts";
import { ensureRoleShims, roleShimsDir } from "./sandbox.ts";

const roles = [["mate", "fleet"], ["worker", "fleet-worker"], ["dreamer", "fleet-dreamer"]] as const;

test.each(["fresh", "legacy"])("%s installs expose role CLI shims without shadowing git or gh", (install) => {
  const root = mkdtempSync(join(tmpdir(), "fleet-shims-"));
  try {
    const shims = join(root, "shims");
    const dirs = [shims, ...roles.map(([role]) => roleShimsDir(shims, role))];
    if (install === "legacy") {
      for (const dir of dirs) {
        mkdirSync(dir, { recursive: true });
        for (const bin of ["git", "gh"]) writeFileSync(join(dir, bin), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      }
    }

    ensureRoleShims(shims);

    for (const dir of dirs) {
      expect(existsSync(join(dir, "git"))).toBe(false);
      expect(existsSync(join(dir, "gh"))).toBe(false);
    }
    for (const [role, bin] of roles) {
      const result = Bun.spawnSync([join(roleShimsDir(shims, role), bin), "--version"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().trim()).toBe(FLEET_AXI_VERSION);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
