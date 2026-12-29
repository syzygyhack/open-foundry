import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { compilePacks, findPacks } from '@openfoundry/packs';

describe('the core pack', () => {
  const { packs, schema } = compilePacks(findPacks({ dirs: [resolve(import.meta.dirname, '../..')] }));

  it('is what other packs name as a dependency', () => {
    expect(packs.map(({ name, version, namespace }) => ({ name, version, namespace })))
      .toEqual([{ name: 'core', version: '1.0.0', namespace: 'openfoundry.core' }]);
  });

  it('has no types of its own, which every deployment would get', () => {
    expect(schema).toEqual({ objectTypes: [], linkTypes: [], actionTypes: [], enums: [] });
  });
});
