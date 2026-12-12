export function removeStaleBuilds(root: string): void;
export function swapIntoPlace(root: string, stage: string, options?: { attempts?: number; delayMs?: number; rename?: (from: string, to: string) => void }): void;
export function pruneDeclarationCache(root: string, cacheDir: string, srcDir?: string, keep?: string[]): void;
export function parseBuildArgs(args: string[]): { "no-cache": boolean };
export function useDeclarationCache(options: { "no-cache": boolean }, env?: Record<string, string | undefined>): boolean;
export function declarationStep(options: {
  root: string;
  command: (outDir: string, infoFile: string | undefined) => string[];
  cache?: boolean;
  cacheDir?: string;
}): (outdir: string) => void;
export function buildDist(options: {
  root: string;
  steps: (outdir: string) => (string[] | (() => void))[];
  stage?: string;
}): void;
