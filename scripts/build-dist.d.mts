export function removeStaleBuilds(root: string): void;
export function swapIntoPlace(root: string, stage: string, options?: { attempts?: number; delayMs?: number; rename?: (from: string, to: string) => void }): void;
export function acquireLock(lockPath: string): boolean;
export function releaseLock(lockPath: string): void;
export function pruneDeclarationCache(root: string, cacheDir: string, srcDir?: string): void;
export function declarationInputs(root: string, extra?: string[], srcDir?: string): string;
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
