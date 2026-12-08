import { expect, test } from "bun:test";
import { runAxi, type AxiBackend, type AxiPrincipal } from "./engine.ts";
import { skillPrompt } from "./skills.ts";

const firstMate = { role: "mate", mateId: "firstmate" } as const;
const lane = { role: "mate", mateId: "infra" } as const;
const worker = { role: "worker", mateId: "firstmate", cardId: "c-1", convId: "w", epoch: 0 } as const;
const dreamer = { role: "dreamer", convId: "dream" } as const;
const skill = (principal: AxiPrincipal, ...args: string[]) => runAxi(principal, {} as AxiBackend, ["skill", ...args]);
const name = "project-setup";
const heading = "# Project and lane setup";

test("mate skill prompt advertises only authorized summaries", () => {
  expect(skillPrompt(firstMate)).toContain("project-setup: Set up a managed project");
  expect(skillPrompt(firstMate)).not.toContain(heading);
  for (const meta of [lane, worker, { ...dreamer, mateId: "firstmate" }, undefined]) expect(skillPrompt(meta)).toBeUndefined();
});

test("First Mate can list skills and request a complete procedure by exact name", async () => {
  const list = await skill(firstMate);
  expect(list.exitCode).toBe(0);
  expect(list.stdout).toContain(`${name}:`);
  expect(list.stdout).not.toContain(heading);
  const result = await skill(firstMate, name);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toStartWith(heading);
  expect(result.stdout).toContain("## Create a lane");
  expect((await skill(firstMate, "../mate.md")).exitCode).not.toBe(0);
});

test("AXI denies hidden procedures independent of the caller's prompt", async () => {
  for (const principal of [lane, worker, dreamer]) {
    const list = await skill(principal);
    expect(list.stdout).not.toContain(name);
    if (principal.role !== "mate") expect(list.exitCode).not.toBe(0);
    const result = await skill(principal, name);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain(heading);
  }
});
