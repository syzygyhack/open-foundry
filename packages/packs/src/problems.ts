/** Something in a pack that stops it from loading, and where it is. */
export interface Problem {
  /** The file, from the folder of the pack. */
  file: string;
  /** The line, from 1; left out where the problem is the file itself. */
  line?: number;
  message: string;
}

/** Everything that is wrong with the packs, not only the first thing. */
export class PackError extends Error {
  constructor(readonly problems: readonly Problem[]) {
    super(`The packs cannot be loaded:\n${problems.map(describe).join('\n')}`);
    this.name = 'PackError';
  }
}

export function describe({ file, line, message }: Problem): string {
  return `  ${file}${line === undefined ? '' : `:${line}`}: ${message}`;
}
