import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { compilePacks, findPacks } from '@openfoundry/packs';
import { toOntologySchema } from '../storage-schema.js';

const packs = resolve(import.meta.dirname, '../../../../domain-packs');
const spiSchema = toOntologySchema(compilePacks(findPacks({ dirs: [packs], names: ['nhs-acute'] })).schema);

describe('what the storage has to know of a schema', () => {
  it('converts object types correctly', () => {
    const patient = spiSchema.objectTypes.find(t => t.name === 'Patient');
    expect(patient).toBeDefined();

    // 'id' field should be excluded (system column)
    const propNames = patient!.properties.map(p => p.name);
    expect(propNames).not.toContain('id');

    // nhsNumber should be present
    expect(propNames).toContain('nhsNumber');

    // Virtual @link fields should be excluded
    expect(propNames).not.toContain('currentWard');
    expect(propNames).not.toContain('currentBed');
    expect(propNames).not.toContain('admissions');
    expect(propNames).not.toContain('consultant');

    // Computed fields should be excluded
    const ward = spiSchema.objectTypes.find(t => t.name === 'Ward');
    const wardProps = ward!.properties.map(p => p.name);
    expect(wardProps).not.toContain('currentOccupancy');
  });

  it('extracts indexes from directives', () => {
    const patient = spiSchema.objectTypes.find(t => t.name === 'Patient');
    expect(patient!.indexes).toBeDefined();

    // nhsNumber has @unique @indexed
    const nhsIdx = patient!.indexes!.find(i => i.field === 'nhsNumber' && i.unique);
    expect(nhsIdx).toBeDefined();

    // name has @searchable
    const nameIdx = patient!.indexes!.find(i => i.field === 'name' && i.indexType === 'FULLTEXT');
    expect(nameIdx).toBeDefined();

    // Consultant gmcNumber has @unique @indexed
    const consultant = spiSchema.objectTypes.find(t => t.name === 'Consultant');
    const gmcIdx = consultant!.indexes!.find(i => i.field === 'gmcNumber' && i.unique);
    expect(gmcIdx).toBeDefined();
  });

  it('converts link types correctly', () => {
    const admittedTo = spiSchema.linkTypes.find(t => t.name === 'AdmittedTo');
    expect(admittedTo).toBeDefined();
    expect(admittedTo!.fromType).toBe('Patient');
    expect(admittedTo!.toType).toBe('Ward');
    expect(admittedTo!.cardinality).toBe('MANY_TO_ONE');
    expect(admittedTo!.properties).toBeDefined();
    expect(admittedTo!.properties!.length).toBeGreaterThanOrEqual(2);

    const occupiesBed = spiSchema.linkTypes.find(t => t.name === 'OccupiesBed');
    expect(occupiesBed!.cardinality).toBe('ONE_TO_ONE');
  });

  it('marks required fields correctly', () => {
    const patient = spiSchema.objectTypes.find(t => t.name === 'Patient');
    const nameField = patient!.properties.find(p => p.name === 'name');
    expect(nameField!.required).toBe(true);

    // nhsNumber is not required (no !)
    const nhsField = patient!.properties.find(p => p.name === 'nhsNumber');
    expect(nhsField!.required).toBe(false);
  });
});
