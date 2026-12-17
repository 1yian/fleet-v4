export const aggregatePath = "e2e/run-e2e.ts";

export function aggregateCommand(args: string[], webBuilt: boolean) {
  const entry = webBuilt ? ["--eval", `await (await import("./${aggregatePath}")).runAggregate(true)`, "--"] : [];
  return [process.execPath, ...entry, aggregatePath, ...args];
}
