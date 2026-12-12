export function removeStaleBuilds(root: string): void;
export function swapIntoPlace(root: string, stage: string, options?: { attempts?: number; delayMs?: number; rename?: (from: string, to: string) => void }): void;
export function acquireLock(lockPath: string): boolean;
export function releaseLock(lockPath: string): void;
export function pruneDeclarationCache(root: string, cacheDir: string, srcDir?: string): void;
export function hasDeclarations(dir: string): boolean;
export function declarationKey(root: string, infoPath: string, options?: { extra?: string[]; srcDir?: string }): { key: string; newest: number } | undefined;
export function parseBuildArgs(args: string[]): { "no-cache": boolean };
export function declarationStep(options: {
  root: string;
  command: (outDir: string, infoFile: string | undefined) => string[];
  cache?: boolean;
  cacheDir?: string;
  infoFile?: string;
  lockFile?: string;
  stampFile?: string;
}): (outdir: string) => void;
export function buildDist(options: {
  root: string;
  steps: (outdir: string) => (string[] | (() => void))[];
  stage?: string;
}): void;
