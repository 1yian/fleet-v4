import { dlopen } from "bun:ffi";

const [source, destination] = process.argv.slice(2);
const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", { clonefile: { args: ["ptr", "ptr", "u32"], returns: "int" } });
const CLONE_NOFOLLOW = 1;
process.exitCode = symbols.clonefile(Buffer.from(`${source}\0`), Buffer.from(`${destination}\0`), CLONE_NOFOLLOW) === 0 ? 0 : 1;
