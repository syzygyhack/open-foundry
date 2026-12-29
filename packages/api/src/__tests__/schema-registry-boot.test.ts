import { describe, it, expect } from 'vitest';
import { InMemorySchemaRegistry, diff, parseOdl } from '@openfoundry/odl';
import type { ParsedSchema } from '@openfoundry/odl';
import { recordSchemaVersion } from '../schema-registry-boot.js';

function emptySchema(): ParsedSchema {
  return { objectTypes: [], linkTypes: [], actionTypes: [], enums: [] };
}

function objectType(name: string, fields: ParsedSchema['objectTypes'][0]['fields']): ParsedSchema['objectTypes'][0] {
  return { kind: 'objectType', name, fields, directives: [{ kind: 'objectType' }] };
}

function field(name: string, typeName: string, nonNull = false): ParsedSchema['objectTypes'][0]['fields'][0] {
  return {
    name,
    type: { name: typeName, nonNull, isList: false, listElementNonNull: false },
    directives: nonNull && name === 'id' ? [{ kind: 'primary' }] : [],
  };
}

const v1 = (): ParsedSchema => ({ ...emptySchema(), objectTypes: [objectType('Patient', [field('id', 'ID', true), field('name', 'String', true)])] });
const v2additive = (): ParsedSchema => ({ ...emptySchema(), objectTypes: [objectType('Patient', [field('id', 'ID', true), field('name', 'String', true), field('notes', 'String')])] });
const v2breaking = (): ParsedSchema => ({ ...emptySchema(), objectTypes: [objectType('Patient', [field('id', 'ID', true)])] });

/** As a `jsonb` column gives it back: shorter keys first, and nothing that is undefined. */
function asJsonb(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(asJsonb);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1)).map(([k, v]) => [k, asJsonb(v)]));
}

describe('recordSchemaVersion (boot wiring)', () => {
  it('records version 1 on an empty registry', async () => {
    const reg = new InMemorySchemaRegistry();
    const r = await recordSchemaVersion(reg, v1());
    expect(r).toMatchObject({ version: 1, recorded: true, breaking: false });
    expect(await reg.getCurrentVersion()).toBe(1);
  });

  it('is a no-op when the schema is unchanged (no version inflation across boots)', async () => {
    const reg = new InMemorySchemaRegistry();
    await recordSchemaVersion(reg, v1());
    const r = await recordSchemaVersion(reg, v1()); // simulates a restart with same packs
    expect(r).toMatchObject({ version: 1, recorded: false, breaking: false });
    expect(await reg.getCurrentVersion()).toBe(1);
  });

  it('records a new version on an additive change (not breaking)', async () => {
    const reg = new InMemorySchemaRegistry();
    await recordSchemaVersion(reg, v1());
    const r = await recordSchemaVersion(reg, v2additive());
    expect(r).toMatchObject({ version: 2, recorded: true, breaking: false });
  });

  it('records a breaking change with the breaking flag (auto-approved, not blocked)', async () => {
    const reg = new InMemorySchemaRegistry();
    await recordSchemaVersion(reg, v1());
    const r = await recordSchemaVersion(reg, v2breaking());
    expect(r.recorded).toBe(true);
    expect(r.version).toBe(2);
    expect(r.breaking).toBe(true);
  });

  it('is a no-op when PostgreSQL gives the keys back in its own order', async () => {
    const reg = new InMemorySchemaRegistry();
    const schema = parseOdl(`type Visit @objectType {
      id: ID! @primary
      days: Int! @constraint(expr: "value > 0")
      others: [Visit!]! @link(type: "After", direction: INBOUND)
    }
    type After @linkType(from: "Visit", to: "Visit", cardinality: MANY_TO_ONE) { id: ID! @primary }`);
    await recordSchemaVersion(reg, schema);
    const stored = asJsonb(await reg.getSchema()) as ParsedSchema;
    expect(JSON.stringify(stored)).not.toBe(JSON.stringify(schema));
    reg.getSchema = async () => stored;
    expect(await recordSchemaVersion(reg, schema)).toEqual({ version: 1, recorded: false, breaking: false });
    expect(diff(stored, schema)).toEqual({ additions: [], removals: [], modifications: [] });
  });

  it('is a no-op for a schema that v0.4.5 recorded, with the interfaces that no type had', async () => {
    const reg = new InMemorySchemaRegistry();
    const schema = parseOdl('type Visit @objectType { id: ID! @primary }');
    const recorded = { ...schema, scalars: [], interfaces: [], objectTypes: schema.objectTypes.map((type) => ({ ...type, interfaces: [] })) };
    await recordSchemaVersion(reg, recorded);
    reg.getSchema = async () => recorded;
    expect(await recordSchemaVersion(reg, schema)).toEqual({ version: 1, recorded: false, breaking: false });
  });

  it('treats type reordering as unchanged (no spurious version from pack discovery order)', async () => {
    const a = objectType('Alpha', [field('id', 'ID', true)]);
    const b = objectType('Beta', [field('id', 'ID', true)]);
    const orderAB: ParsedSchema = { ...emptySchema(), objectTypes: [a, b] };
    const orderBA: ParsedSchema = { ...emptySchema(), objectTypes: [b, a] };

    const reg = new InMemorySchemaRegistry();
    await recordSchemaVersion(reg, orderAB);
    // Same types, different discovery/merge order → must NOT mint a new version.
    const r = await recordSchemaVersion(reg, orderBA);
    expect(r).toMatchObject({ version: 1, recorded: false });
    expect(await reg.getCurrentVersion()).toBe(1);
  });
});
