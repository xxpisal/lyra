import type { ExecFileSyncOptions } from "node:child_process";

export function execNpmSync(args: readonly string[], options?: ExecFileSyncOptions): string | Buffer;
