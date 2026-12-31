import { parseOdl } from '@openfoundry/odl';
import { expect, it } from 'vitest';
import { validateLinkProperties, validateParameterValues } from '../objects/validation.js';

const schema = parseOdl(`
type Stay @objectType { id: ID! @primary }
type Next @linkType(from: "Stay", to: "Stay", cardinality: MANY_TO_MANY) { id: ID! @primary  day: Date  at: DateTime  length: Duration  place: GeoPoint  page: URI  price: Decimal }
`);
const { fields } = schema.linkTypes[0]!;

const right: Record<string, unknown[]> = {
  day: ['2026-01-31', '1899-12-31'],
  at: ['2026-01-31T10:00:00Z', '2026-01-31T10:00Z', '2026-01-31T10:00:00.1234567+01:00'],
  length: ['P1DT2H', 'P18W', 'PT0S', 'PT1.5S'],
  place: [{ lat: 51.5, lon: -0.13 }, { lat: -90, lon: 180 }],
  page: ['https://example.org/a', 'urn:oid:1.2.3'],
  price: ['10.50', '0', '-0.1', '12345678901234567890123456789.123456789'],
};
// PostgreSQL would take most of the times: the first day as the 3rd of February.
const wrong: Record<string, unknown[]> = {
  day: ['02/03/1990', '2026-02-30', 'tomorrow', 'infinity', '2026-01-31T00:00:00Z', '', 20260131, new Date()],
  at: ['2026-01-31', '2026-01-31T10:00:00', '2026-01-31 10:00:00Z', 'now', '2026-01-31T25:00:00Z', 1769853600, new Date()],
  length: ['P', 'PT', '2 hours', '7200s', 'PT2H1', 'P-1D', 7200, {}],
  place: [[51.5, -0.13], { lat: 91, lon: 0 }, { lat: 1 }, { lat: '1', lon: '2' }, { lat: 1, lon: 2, name: 'x' }, { lat: NaN, lon: 0 }, '51.5,-0.13'],
  page: ['example', '', 1],
  // Never rounded, and never through a number that is not exact.
  price: [10.5, '1.1234567891', '123456789012345678901234567890', '1e5', '10,50', '+1', '.5', '1.', '01', ' 1', '', 'NaN'],
};

it.each(Object.keys(right))('a %s is what the specification says, for parameters and for what is stored', async (field) => {
  const failures = async (value: unknown) => [
    validateParameterValues(schema, fields, { [field]: value }).length, (await validateLinkProperties(schema, 'Next', { [field]: value }, undefined)).failures.length,
  ];
  for (const value of right[field]!) expect(await failures(value), JSON.stringify(value)).toEqual([0, 0]);
  for (const value of wrong[field]!) expect(await failures(value), JSON.stringify(value)).toEqual([1, 1]);
});

it('says how a value is written, and does not repeat the one that was given', () => {
  const [failure] = validateParameterValues(schema, fields, { day: '02/03/1990' });
  expect(failure!.message).toBe('Parameter "day" must be of type Date, such as 2026-01-31');
});
