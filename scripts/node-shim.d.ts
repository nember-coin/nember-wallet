// The few Node.js names the helper scripts use (the project has no @types/node on purpose).
declare const process: { argv: string[] };
declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function writeFileSync(path: string, data: string): void;
}
