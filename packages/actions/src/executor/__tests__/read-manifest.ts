import { parse } from 'yaml';
import type { ActionManifest } from '../../manifest.js';

/** A manifest as the packs give it. Whether it is right is checked there. */
export const readManifest = (text: string): ActionManifest => (
  { preconditions: [], effects: [], sideEffects: [], ...parse(text) as Pick<ActionManifest, 'action'> }
);
