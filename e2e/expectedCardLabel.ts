import assert from "node:assert/strict";

export function expectedCardLabel(key: string) {
  assert(key.startsWith("c-"), `Expected a stored card key, got ${key}`);
  const digits = key.slice(2);
  assert.match(digits, /^\d+$/u);
  return `#${digits}`;
}
