import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Every use of what the layer is made of, whether as a property or taken out of an object. */
const around = (text: string): string[] => [...text.matchAll(/(?:\.|[{,[]\s*['"]?)(authorizationService|consentService|objectManager|linkManager|storage)\b|consent\/subjects/g)].map(([found]) => found);

/** What a client may see is decided in `reads/`. An interface that asks for itself would have to decide it again. */
describe.each(['graphql', 'rest', 'fhir', 'cdm'])('%s', (name) => {
  const dir = resolve(import.meta.dirname, '..', name);
  // `types.ts` of GraphQL declares what the API is made of.
  const files = readdirSync(dir, { recursive: true, encoding: 'utf-8' }).filter((file) => file.endsWith('.ts') && !(name === 'graphql' && file === 'types.ts'));

  it('reads only through `reads/`', () => {
    expect(files.length).toBeGreaterThan(2);
    for (const file of files) expect(around(readFileSync(resolve(dir, file), 'utf-8')), file).toEqual([]);
  });
});

it('knows a way around when it sees one', () => {
  for (const text of ['deps.storage.getObject()', "deps['objectManager']", 'const { linkManager } = deps', 'const {\n  schema,\n  authorizationService,\n} = deps', "from '../consent/subjects.js'"]) expect(around(text), text).toHaveLength(1);
});
