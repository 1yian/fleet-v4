import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import deploy from "../docs/fleet-v4-maverick-deploy.json";
import type { HostConfig } from "../src/config/schema.ts";
import { runHostCheck, shellQuote } from "../src/runner/hosts.ts";

export function maverickWatchFixture(host: HostConfig, port: number, home: string) {
  const logs = join(home, ".fleet-v4", "logs");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "deploy.log"), "restarted on abc1234\n");
  const health = deploy.health.replaceAll("http://127.0.0.1:4200/", `http://127.0.0.1:${port}/`);
  if (health === deploy.health) throw new Error("Cannot bind the Maverick health command to the fixture port");
  return () => runHostCheck(host, `export HOME=${shellQuote(home)}; ${health}`, 15_000);
}
