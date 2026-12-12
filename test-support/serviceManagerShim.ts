import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [tool, ...args] = process.argv.slice(2), home = process.env["HOME"]!, pidFile = join(home, "service.pid");
const unitPath = tool === "launchctl" ? join(home, "Library", "LaunchAgents", "dev.fleet.v4.plist") : join(home, ".config", "systemd", "user", "fleet-v4.service");
const unescape = (v: string) => v.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
const unquote = (v: string) => JSON.parse(v) as string;

function readUnit() {
  const text = readFileSync(unitPath, "utf8");
  if (tool === "launchctl") {
    const argv = [...text.match(/<key>ProgramArguments<\/key><array>(.*?)<\/array>/su)![1]!.matchAll(/<string>(.*?)<\/string>/gu)].map((m) => unescape(m[1]!));
    const env = Object.fromEntries([...text.match(/<key>EnvironmentVariables<\/key><dict>(.*?)<\/dict>/su)![1]!.matchAll(/<key>(.*?)<\/key><string>(.*?)<\/string>/gu)].map((m) => [unescape(m[1]!), unescape(m[2]!)]));
    return { argv, env, cwd: unescape(text.match(/<key>WorkingDirectory<\/key><string>(.*?)<\/string>/u)![1]!) };
  }
  const argv = [...text.match(/^ExecStart=(.*)$/mu)![1]!.matchAll(/"(?:[^"\\]|\\.)*"/gu)].map((m) => unquote(m[0]));
  const env = Object.fromEntries([...text.matchAll(/^Environment=(".*")$/gmu)].map((m) => { const pair = unquote(m[1]!), at = pair.indexOf("="); return [pair.slice(0, at), pair.slice(at + 1)]; }));
  return { argv, env, cwd: text.match(/^WorkingDirectory=(.*)$/mu)![1]! };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function stop() {
  if (!existsSync(pidFile)) return;
  const pid = Number(readFileSync(pidFile, "utf8"));
  try { process.kill(pid, "SIGTERM"); } catch {}
  for (let i = 0; i < 30 && alive(pid); i++) await Bun.sleep(100);
  if (alive(pid)) { try { process.kill(pid, "SIGKILL"); } catch {} await Bun.sleep(200); }
  rmSync(pidFile, { force: true });
}
async function start() {
  await stop();
  const { argv, env, cwd } = readUnit(), logs = join(home, "service-logs");
  mkdirSync(logs, { recursive: true });
  const out = openSync(join(logs, "out.log"), "a");
  const child = spawn(argv[0]!, argv.slice(1), { cwd, env, detached: true, stdio: ["ignore", out, out] });
  closeSync(out); child.unref();
  writeFileSync(pidFile, String(child.pid));
}

const verb = args.find((a) => ["bootstrap", "bootout", "enable", "restart", "start", "stop", "show", "print"].includes(a));
const failFile = join(home, "shim-fail"), failing = existsSync(failFile) ? readFileSync(failFile, "utf8").split(/\s+/u) : [];
const managerPid = () => { const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0; return alive(pid) ? pid : 0; };
const reportedPid = () => existsSync(join(home, "shim-main-pid")) ? Number(readFileSync(join(home, "shim-main-pid"), "utf8")) : managerPid();
if (verb && failing.includes(verb)) { console.error(`${tool} ${verb} rejected`); process.exit(1); }
if (verb === "bootstrap" || verb === "restart") await start();
else if (verb === "enable" || verb === "start") { if (!managerPid()) await start(); }
else if (verb === "bootout" || verb === "stop") await stop();
else if (verb === "show" || verb === "print") {
  if (!existsSync(unitPath)) process.exit(1);
  console.log(verb === "show" ? `LoadState=loaded\nMainPID=${reportedPid()}` : `pid = ${reportedPid()}`);
}
