import { describe, expect, beforeEach } from 'vitest';
import { it } from '../known-failures.js';
import type { StorageProvider, FilterExpression } from '@openfoundry/spi';
import type { ProviderFactory } from '../suite.js';
import { tenantA, baseSchema } from '../fixtures.js';

export function registerQueryTests(name: string, factory: ProviderFactory): void {
  describe(`[${name}] SPI Conformance: Queries`, () => {
    let provider: StorageProvider;

    beforeEach(async () => {
      provider = await factory();
      await provider.applySchema(tenantA, baseSchema);
    });

    // Seed data for most filter tests
    async function seedPatients() {
      await provider.createObject(tenantA, 'Patient', { name: 'Alice', age: 30, status: 'active', email: 'alice@example.com', score: 95.5 });
      await provider.createObject(tenantA, 'Patient', { name: 'Bob', age: 25, status: 'active', email: 'bob@test.org', score: 82.0 });
      await provider.createObject(tenantA, 'Patient', { name: 'Charlie', age: 40, status: 'inactive', email: 'charlie@example.com', score: 70.5 });
      await provider.createObject(tenantA, 'Patient', { name: 'Diana', age: 35, status: 'active', email: 'diana@test.org', score: 88.0 });
      await provider.createObject(tenantA, 'Patient', { name: 'Eve', age: 28, status: 'pending', email: 'eve@example.com', score: 91.0 });
    }

    // ─── Unset values (null) ───

    describe('filters and unset values', () => {
      beforeEach(async () => {
        await seedPatients();
        // Frank has no status.
        await provider.createObject(tenantA, 'Patient', { name: 'Frank', age: 50 });
      });

      const names = (items: Array<Record<string, unknown>>) => items.map((i) => i.name).sort();

      it('neq matches a record whose field is unset', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'status', operator: 'neq', value: 'inactive' });
        expect(names(page.items)).toEqual(['Alice', 'Bob', 'Diana', 'Eve', 'Frank']);
      });

      it('not(eq) matches a record whose field is unset', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', {
          not: { field: 'status', operator: 'eq', value: 'active' },
        });
        expect(names(page.items)).toEqual(['Charlie', 'Eve', 'Frank']);
      });

      it('eq null matches only the record whose field is unset', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'status', operator: 'eq', value: null });
        expect(names(page.items)).toEqual(['Frank']);
      });

      it('in with a null member also matches an unset field', async () => {
        const only = await provider.queryObjects(tenantA, 'Patient', { field: 'status', operator: 'in', value: [null] });
        expect(names(only.items)).toEqual(['Frank']);
        const mixed = await provider.queryObjects(tenantA, 'Patient', {
          field: 'status',
          operator: 'in',
          value: [null, 'pending'],
        });
        expect(names(mixed.items).sort()).toEqual(['Eve', 'Frank']);
      });

      it('eq on a value never matches an unset field', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', {
          or: [{ field: 'status', operator: 'eq', value: 'pending' }, { field: 'status', operator: 'eq', value: 'x' }],
        });
        expect(names(page.items)).toEqual(['Eve']);
      });

      it('not(and) with an unset field negates as if the comparison were false', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', {
          not: { and: [{ field: 'status', operator: 'eq', value: 'active' }, { field: 'age', operator: 'gte', value: 30 }] },
        });
        expect(names(page.items)).toEqual(['Bob', 'Charlie', 'Eve', 'Frank']);
      });
    });

    // ─── Filter - Equality ───

    describe('filter: eq', () => {
      beforeEach(seedPatients);

      it('matches exact string value', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'name', operator: 'eq', value: 'Alice' });
        expect(page.items).toHaveLength(1);
        expect(page.items[0]!.name).toBe('Alice');
      });

      it('matches exact number value', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'age', operator: 'eq', value: 30 });
        expect(page.items).toHaveLength(1);
        expect(page.items[0]!.name).toBe('Alice');
      });

      it('matches float value', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'score', operator: 'eq', value: 82.0 });
        expect(page.items).toHaveLength(1);
        expect(page.items[0]!.name).toBe('Bob');
      });

      it('returns empty when no match', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'name', operator: 'eq', value: 'NonExistent' });
        expect(page.items).toHaveLength(0);
      });

      it('rejects a filter on an undeclared field with INVALID_FILTER', async () => {
        await expect(
          provider.queryObjects(tenantA, 'Patient', { field: 'nonexistent', operator: 'eq', value: 'x' }),
        ).rejects.toMatchObject({ code: 'INVALID_FILTER' });
      });

      it('rejects a sort or an aggregate by an undeclared field with VALIDATION_ERROR', async () => {
        const refused = { code: 'VALIDATION_ERROR' };
        await expect(provider.queryObjects(tenantA, 'Patient', { and: [] }, { orderBy: [{ field: 'nonexistent', direction: 'asc' }] })).rejects.toMatchObject(refused);
        await expect(provider.aggregateObjects(tenantA, 'Patient', { fields: [{ field: '*', fn: 'count' }], groupBy: ['nonexistent'] })).rejects.toMatchObject(refused);
        await expect(provider.aggregateObjects(tenantA, 'Patient', { fields: [], groupBy: ['name'] })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
        await expect(provider.aggregateObjects(tenantA, 'Patient', { fields: [{ field: 'nonexistent', fn: 'max' }] })).rejects.toMatchObject(refused);
      });

      it('finds by days, times and durations, and rejects what is none with INVALID_FILTER', async () => {
        const made = await provider.createObject(tenantA, 'Appointment', { day: '1990-07-02', startsAt: '2026-07-01T09:30:00.000Z', length: 'PT45M' });
        expect(made).toMatchObject({ day: '1990-07-02', startsAt: '2026-07-01T09:30:00.000Z', length: 'PT45M' });
        const find = (field: string, value: unknown, operator: 'eq' | 'in' | 'contains' = 'eq') => provider.queryObjects(tenantA, 'Appointment', { not: { not: { field, operator, value } } });
        for (const [field, value] of [['day', '1990-07-02'], ['startsAt', '2026-07-01T09:30:00.000Z'], ['length', 'PT45M']] as const) {
          expect((await find(field, value)).items.map((o) => o._id), field).toEqual([made._id]);
          expect((await find(field, [value], 'in')).items, field).toHaveLength(1);
        }
        const range = async (field: string, operator: 'gt' | 'gte' | 'lt' | 'lte', value: string) => (await provider.queryObjects(tenantA, 'Appointment', { field, operator, value })).items.length;
        for (const [field, before, same, after] of [['day', '1990-07-01', '1990-07-02', '1990-07-03'], ['startsAt', '2026-07-01T10:29:59+01:00', '2026-07-01T10:30:00+01:00', '2026-07-01T09:30:01Z']] as const) {
          expect([await range(field, 'gt', before), await range(field, 'gt', same), await range(field, 'gte', same), await range(field, 'gte', after)], field).toEqual([1, 0, 1, 0]);
          expect([await range(field, 'lt', after), await range(field, 'lt', same), await range(field, 'lte', same), await range(field, 'lte', before)], field).toEqual([1, 0, 1, 0]);
        }
        const wrong: Array<[string, unknown]> = [
          ['day', '02/07/1990'], ['day', '1990-02-30'], ['day', 'tomorrow'], ['day', '1990-07-02T00:00:00Z'], ['day', 19900702],
          ['startsAt', '2026-07-01'], ['startsAt', '2026-07-01T09:30:00'], ['startsAt', 'now'], ['_createdAt', 'yesterday'], ['length', '45 minutes'], ['length', 'P'],
        ];
        for (const [field, value] of wrong) {
          await expect(find(field, value), `${field} ${String(value)}`).rejects.toMatchObject({ code: 'INVALID_FILTER' });
          await expect(find(field, [value], 'in'), `${field} ${String(value)}`).rejects.toMatchObject({ code: 'INVALID_FILTER' });
        }
        await expect(find('day', '1990', 'contains')).rejects.toMatchObject({ code: 'INVALID_FILTER' });
        for (const [field, value] of [['day', '9999-12-31'], ['day', '0001-01-01'], ['startsAt', '9999-12-31T23:59:59.999999999-15:59'], ['length', 'P9999Y999999M'], ['length', 'PT99999999H99999999M999999999.999999S']] as const) {
          expect((await find(field, value)).items, value).toEqual([]);
        }
      });

      it('keeps a Decimal exactly, compares it as a number, and calculates with it', async () => {
        const large = '12345678901234567890123456789.123456789';
        const given = ['10.50', '9.9', '-3', '0.000000001', large, '-0.0'];
        const made = [];
        for (const price of given) made.push(await provider.createObject(tenantA, 'Appointment', { status: 'decimal', price }));
        expect(made.map((o) => o['price'])).toEqual(['10.5', '9.9', '-3', '0.000000001', large, '0']);
        expect((await provider.updateObject(tenantA, 'Appointment', made[1]!._id, { price: '100.10' }))['price']).toBe('100.1');
        await provider.createObject(tenantA, 'Appointment', { status: 'decimal' });

        const mine = { field: 'status', operator: 'eq' as const, value: 'decimal' };
        const find = async (operator: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in', value: unknown) => (
          await provider.queryObjects(tenantA, 'Appointment', { and: [mine, { field: 'price', operator, value }] })).items.map((o) => o['price']).sort();
        expect(await find('eq', '10.500')).toEqual(['10.5']);
        expect(await find('in', ['10.50', '-3.0'])).toEqual(['-3', '10.5']);
        // As texts, 100.1 would come before 9.
        expect(await find('gt', '9')).toEqual(['10.5', '100.1', large].sort());
        expect(await find('gte', '10.50')).toEqual(['10.5', '100.1', large].sort());
        expect(await find('lt', '0.0')).toEqual(['-3']);
        expect(await find('gt', '12345678901234567890123456789.123456788')).toEqual([large]);
        for (const wrong of [10.5, '1e5', '1.1234567891', '123456789012345678901234567890', '10,50', 'NaN', '']) {
          await expect(find('eq', wrong), String(wrong)).rejects.toMatchObject({ code: 'INVALID_FILTER' });
        }
        const sorted = await provider.queryObjects(tenantA, 'Appointment', { and: [mine, { field: 'price', operator: 'exists', value: true }] }, { orderBy: [{ field: 'price', direction: 'desc' }] });
        expect(sorted.items.map((o) => o['price'])).toEqual([large, '100.1', '10.5', '0.000000001', '0', '-3']);

        const { groups } = await provider.aggregateObjects(tenantA, 'Appointment', { filter: mine, fields: (['sum', 'avg', 'min', 'max', 'count'] as const).map((fn) => ({ field: 'price', fn, alias: fn })) });
        expect(groups).toEqual([{ keys: {}, values: { sum: '12345678901234567890123456896.72345679', avg: '2057613150205761315020576149.453909465', min: '-3', max: large, count: 6 } }]);
        // Half a billionth goes away from zero, on both sides.
        for (const [kind, prices, avg] of [['up', ['0.000000001', '0.000000002'], '0.000000002'], ['down', ['-0.000000001', '-0.000000002'], '-0.000000002']] as const) {
          for (const price of prices) await provider.createObject(tenantA, 'Appointment', { status: kind, price });
          const half = await provider.aggregateObjects(tenantA, 'Appointment', { filter: { field: 'status', operator: 'eq', value: kind }, fields: [{ field: 'price', fn: 'avg', alias: 'avg' }] });
          expect(half.groups[0]!.values['avg'], kind).toBe(avg);
        }
        // Rounded once: 500 of 1001 is less than half, and more only to somebody who has rounded it before.
        for (let n = 0; n < 1001; n += 1) await provider.createObject(tenantA, 'Appointment', { status: 'many', price: n < 500 ? '20000.000000001' : '20000' });
        const many = await provider.aggregateObjects(tenantA, 'Appointment', { filter: { field: 'status', operator: 'eq', value: 'many' }, fields: [{ field: 'price', fn: 'avg', alias: 'avg' }] });
        expect(many.groups[0]!.values['avg']).toBe('20000');
        const none = await provider.aggregateObjects(tenantA, 'Appointment', { filter: { field: 'status', operator: 'eq', value: 'nobody' }, fields: [{ field: 'price', fn: 'sum' }] });
        expect(none.groups).toEqual([{ keys: {}, values: { sum_price: null } }]);
        const keys = await provider.aggregateObjects(tenantA, 'Appointment', { filter: { and: [mine, { field: 'price', operator: 'lt', value: '0' }] }, fields: [{ field: '*', fn: 'count' }], groupBy: ['price'] });
        expect(keys.groups).toEqual([{ keys: { price: '-3' }, values: { 'count_*': 1 } }]);
      }, 60_000);

      it('compares a URI with a URI, and a place only with null', async () => {
        const made = await provider.createObject(tenantA, 'Appointment', { place: { lat: 51.5, lon: -0.1 }, page: 'https://example.org/a' });
        const find = async (field: string, operator: 'eq' | 'neq' | 'contains' | 'exists', value: unknown) => (
          await provider.queryObjects(tenantA, 'Appointment', { and: [{ field: '_id', operator: 'eq', value: made._id }, { field, operator, value }] })).items.length;
        expect(await find('page', 'eq', 'https://example.org/a')).toBe(1);
        expect(await find('page', 'contains', 'example')).toBe(1);
        expect(await find('place', 'neq', null)).toBe(1);
        expect(await find('place', 'exists', true)).toBe(1);
        await expect(find('page', 'eq', 'example')).rejects.toMatchObject({ code: 'INVALID_FILTER' });
        await expect(provider.aggregateObjects(tenantA, 'Appointment', { fields: [{ field: '*', fn: 'count' }], groupBy: ['place'] })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
        for (const value of [{ lat: 51.5, lon: -0.1 }, '{"lat":51.5,"lon":-0.1}']) await expect(find('place', 'eq', value)).rejects.toMatchObject({ code: 'INVALID_FILTER' });
      });

      it('calculates with numbers only', async () => {
        await expect(provider.aggregateObjects(tenantA, 'Appointment', { fields: [{ field: '*', fn: 'max' }] })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
        for (const field of ['day', 'startsAt', 'length', 'status']) {
          await expect(provider.aggregateObjects(tenantA, 'Appointment', { fields: [{ field, fn: 'max' }] }), field).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
          await expect(provider.aggregateObjects(tenantA, 'Appointment', { fields: [{ field, fn: 'count' }] }), field).resolves.toBeDefined();
        }
      });

      it('rejects inherited JavaScript names as undeclared fields', async () => {
        for (const field of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
          await expect(
            provider.queryObjects(tenantA, 'Patient', { field, operator: 'eq', value: null }),
            field,
          ).rejects.toMatchObject({ code: 'INVALID_FILTER' });
        }
      });

      it('rejects an undeclared field nested in and/or/not, and with no rows of the type', async () => {
        const nested = {
          and: [
            { field: 'name', operator: 'eq', value: 'Alice' },
            { not: { or: [{ field: 'nonexistent', operator: 'exists', value: false }] } },
          ],
        } as FilterExpression;
        await expect(provider.queryObjects(tenantA, 'Patient', nested)).rejects.toMatchObject({ code: 'INVALID_FILTER' });
        // Appointment has no rows here: the answer must not depend on data.
        await expect(
          provider.queryObjects(tenantA, 'Appointment', { field: 'nonexistent', operator: 'exists', value: false }),
        ).rejects.toMatchObject({ code: 'INVALID_FILTER' });
      });

      it('rejects a filter that it would have to pass over in part', async () => {
        const name = { field: 'name', operator: 'eq', value: 'Alice' };
        const wrong: [string, unknown][] = [
          ['an operator that there is not', { field: 'name', operator: 'equals', value: 'Alice' }],
          ['no operator', { field: 'name', value: 'Alice' }],
          ['a word that there is not', { AND: [name] }],
          ['a word too many', { ...name, not: name }],
          ['two groups in one', { and: [name], or: [name] }],
          ['a group that is no list', { and: name }],
          ['a member that is no filter', { or: ['Alice'] }],
          ['a list instead of a filter', [name]],
          ['"in" without a list', { field: 'name', operator: 'in', value: 'Alice' }],
          ['nothing to compare with', { field: 'age', operator: 'gt', value: null }],
          ['nothing to look for', { field: 'name', operator: 'contains' }],
          ['no value, which is not the same as null', { field: 'name', operator: 'eq' }],
          ['"exists" without a yes or no', { field: 'name', operator: 'exists' }],
          ['"exists" with null', { field: 'name', operator: 'exists', value: null }],
          ['"exists" with a text, of which "false" was true', { field: 'name', operator: 'exists', value: 'false' }],
        ];
        for (const [what, filter] of wrong) {
          for (const nested of [filter, { not: { and: [filter] } }]) {
            await expect(provider.queryObjects(tenantA, 'Patient', nested as FilterExpression), what).rejects.toMatchObject({ code: 'INVALID_FILTER' });
          }
        }
      });

      it('finds everything for all of nothing, and nothing for any of nothing', async () => {
        const all = await provider.queryObjects(tenantA, 'Patient', { and: [] });
        expect(all.items.length).toBeGreaterThan(0);
        expect((await provider.queryObjects(tenantA, 'Patient', {} as FilterExpression)).items).toHaveLength(all.items.length);
        expect((await provider.queryObjects(tenantA, 'Patient', { or: [] })).items).toHaveLength(0);
      });

      it('accepts system fields in either spelling, on a live and a deleted row', async () => {
        const live = await provider.createObject(tenantA, 'Patient', { name: 'SysLive' });
        const gone = await provider.createObject(tenantA, 'Patient', { name: 'SysGone' });
        await provider.deleteObject(tenantA, 'Patient', gone._id, 'soft');
        const ids = { field: '_id', operator: 'in', value: [live._id, gone._id] } as FilterExpression;
        const opts = { includeDeleted: true };
        const run = async (f: FilterExpression) =>
          (await provider.queryObjects(tenantA, 'Patient', { and: [ids, f] }, opts)).items.map((i) => i._id);
        for (const field of ['_deletedAt', '_deleted_at']) {
          expect(await run({ field, operator: 'exists', value: true })).toEqual([gone._id]);
          expect(await run({ field, operator: 'exists', value: false })).toEqual([live._id]);
          // An unset system field is null, as an unset property is.
          expect(await run({ field, operator: 'eq', value: null })).toEqual([live._id]);
          expect(await run({ field, operator: 'neq', value: null })).toEqual([gone._id]);
        }
      });
    });

    // ─── Filter - Inequality ───

    describe('filter: neq', () => {
      beforeEach(seedPatients);

      it('excludes matching string values', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'status', operator: 'neq', value: 'inactive' });
        expect(page.items).toHaveLength(4);
      });

      it('excludes matching number values', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'age', operator: 'neq', value: 30 });
        expect(page.items).toHaveLength(4);
      });

      it('returns all when value does not exist in data', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'status', operator: 'neq', value: 'archived' });
        expect(page.items).toHaveLength(5);
      });

      it('on string field', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'name', operator: 'neq', value: 'Alice' });
        expect(page.items).toHaveLength(4);
        expect(page.items.every(i => i.name !== 'Alice')).toBe(true);
      });
    });

    // ─── Filter - Comparison ───

    describe('filter: comparison', () => {
      beforeEach(seedPatients);

      it('gt returns values greater than threshold', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'age', operator: 'gt', value: 30 });
        expect(page.items).toHaveLength(2); // Charlie 40, Diana 35
      });

      it('gte returns values greater than or equal', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'age', operator: 'gte', value: 30 });
        expect(page.items).toHaveLength(3); // Alice 30, Charlie 40, Diana 35
      });

      it('lt returns values less than threshold', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'age', operator: 'lt', value: 30 });
        expect(page.items).toHaveLength(2); // Bob 25, Eve 28
      });

      it('lte returns values less than or equal', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'age', operator: 'lte', value: 30 });
        expect(page.items).toHaveLength(3); // Alice 30, Bob 25, Eve 28
      });

      it('gt with boundary value excludes exact match', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'age', operator: 'gt', value: 25 });
        expect(page.items.every(i => (i.age as number) > 25)).toBe(true);
      });

      it('gte with boundary value includes exact match', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'age', operator: 'gte', value: 25 });
        expect(page.items.some(i => i.age === 25)).toBe(true);
      });
    });

    // ─── Filter - String operators ───

    describe('filter: string operators', () => {
      beforeEach(seedPatients);

      it('contains matches substring', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'name', operator: 'contains', value: 'li' });
        expect(page.items).toHaveLength(2); // Alice, Charlie
      });

      it('contains is case-sensitive', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'name', operator: 'contains', value: 'LI' });
        expect(page.items).toHaveLength(0);
      });

      it('startsWith matches prefix', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'name', operator: 'startsWith', value: 'Al' });
        expect(page.items).toHaveLength(1);
        expect(page.items[0]!.name).toBe('Alice');
      });

      it('startsWith with full string', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'name', operator: 'startsWith', value: 'Bob' });
        expect(page.items).toHaveLength(1);
      });

      it('startsWith returns empty for non-matching prefix', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'name', operator: 'startsWith', value: 'Zz' });
        expect(page.items).toHaveLength(0);
      });
    });

    // ─── Filter - in ───

    describe('filter: in', () => {
      beforeEach(seedPatients);

      it('matches values in array', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'name', operator: 'in', value: ['Alice', 'Charlie'] });
        expect(page.items).toHaveLength(2);
      });

      it('with single value', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'name', operator: 'in', value: ['Bob'] });
        expect(page.items).toHaveLength(1);
        expect(page.items[0]!.name).toBe('Bob');
      });

      it('with empty array returns no results', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'name', operator: 'in', value: [] });
        expect(page.items).toHaveLength(0);
      });

      it('with all values returns all', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient', {
          field: 'name', operator: 'in', value: ['Alice', 'Bob', 'Charlie', 'Diana', 'Eve'],
        });
        expect(page.items).toHaveLength(5);
      });
    });

    // ─── Filter - exists ───

    describe('filter: exists', () => {
      it('exists true returns objects with field set', async () => {
        await provider.createObject(tenantA, 'Patient', { name: 'HasAge', age: 30 });
        await provider.createObject(tenantA, 'Patient', { name: 'NoAge' });
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'age', operator: 'exists', value: true });
        expect(page.items.length).toBeGreaterThanOrEqual(1);
        expect(page.items.every(i => i.age !== undefined && i.age !== null)).toBe(true);
      });

      it('exists false returns objects without field', async () => {
        await provider.createObject(tenantA, 'Patient', { name: 'HasAge', age: 30 });
        await provider.createObject(tenantA, 'Patient', { name: 'NoAge' });
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'age', operator: 'exists', value: false });
        expect(page.items.length).toBeGreaterThanOrEqual(1);
        expect(page.items.every(i => i.age === undefined || i.age === null)).toBe(true);
      });

      it('exists true on universal field matches all', async () => {
        await seedPatients();
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'name', operator: 'exists', value: true });
        expect(page.items).toHaveLength(5);
      });

      it('exists false on universal field matches none', async () => {
        await seedPatients();
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'name', operator: 'exists', value: false });
        expect(page.items).toHaveLength(0);
      });
    });

    // ─── Logical - AND ───

    describe('filter: AND', () => {
      beforeEach(seedPatients);

      it('two conditions narrow results', async () => {
        const filter: FilterExpression = {
          and: [
            { field: 'status', operator: 'eq', value: 'active' },
            { field: 'age', operator: 'gt', value: 26 },
          ],
        };
        const page = await provider.queryObjects(tenantA, 'Patient', filter);
        expect(page.items).toHaveLength(2); // Alice 30, Diana 35
      });

      it('three conditions', async () => {
        const filter: FilterExpression = {
          and: [
            { field: 'status', operator: 'eq', value: 'active' },
            { field: 'age', operator: 'gt', value: 26 },
            { field: 'score', operator: 'gt', value: 90 },
          ],
        };
        const page = await provider.queryObjects(tenantA, 'Patient', filter);
        expect(page.items).toHaveLength(1); // Alice
      });

      it('contradictory conditions return empty', async () => {
        const filter: FilterExpression = {
          and: [
            { field: 'status', operator: 'eq', value: 'active' },
            { field: 'status', operator: 'eq', value: 'inactive' },
          ],
        };
        const page = await provider.queryObjects(tenantA, 'Patient', filter);
        expect(page.items).toHaveLength(0);
      });

      it('single condition behaves as that filter', async () => {
        const filter: FilterExpression = {
          and: [{ field: 'name', operator: 'eq', value: 'Alice' }],
        };
        const page = await provider.queryObjects(tenantA, 'Patient', filter);
        expect(page.items).toHaveLength(1);
      });

      it('nested AND filters', async () => {
        const filter: FilterExpression = {
          and: [
            { and: [{ field: 'status', operator: 'eq', value: 'active' }] },
            { field: 'age', operator: 'lt', value: 35 },
          ],
        };
        const page = await provider.queryObjects(tenantA, 'Patient', filter);
        expect(page.items).toHaveLength(2); // Alice 30, Bob 25
      });
    });

    // ─── Logical - OR ───

    describe('filter: OR', () => {
      beforeEach(seedPatients);

      it('two conditions broaden results', async () => {
        const filter: FilterExpression = {
          or: [
            { field: 'name', operator: 'eq', value: 'Alice' },
            { field: 'name', operator: 'eq', value: 'Charlie' },
          ],
        };
        const page = await provider.queryObjects(tenantA, 'Patient', filter);
        expect(page.items).toHaveLength(2);
      });

      it('non-matching conditions return empty', async () => {
        const filter: FilterExpression = {
          or: [
            { field: 'name', operator: 'eq', value: 'Nobody1' },
            { field: 'name', operator: 'eq', value: 'Nobody2' },
          ],
        };
        const page = await provider.queryObjects(tenantA, 'Patient', filter);
        expect(page.items).toHaveLength(0);
      });

      it('one matching condition returns that match', async () => {
        const filter: FilterExpression = {
          or: [
            { field: 'name', operator: 'eq', value: 'Alice' },
            { field: 'name', operator: 'eq', value: 'Nobody' },
          ],
        };
        const page = await provider.queryObjects(tenantA, 'Patient', filter);
        expect(page.items).toHaveLength(1);
        expect(page.items[0]!.name).toBe('Alice');
      });

      it('all conditions matching returns all matches', async () => {
        const filter: FilterExpression = {
          or: [
            { field: 'status', operator: 'eq', value: 'active' },
            { field: 'status', operator: 'eq', value: 'inactive' },
            { field: 'status', operator: 'eq', value: 'pending' },
          ],
        };
        const page = await provider.queryObjects(tenantA, 'Patient', filter);
        expect(page.items).toHaveLength(5);
      });
    });

    // ─── Logical - NOT ───

    describe('filter: NOT', () => {
      beforeEach(seedPatients);

      it('inverts a condition', async () => {
        const filter: FilterExpression = {
          not: { field: 'status', operator: 'eq', value: 'active' },
        };
        const page = await provider.queryObjects(tenantA, 'Patient', filter);
        expect(page.items).toHaveLength(2); // Charlie inactive, Eve pending
      });

      it('NOT eq acts as neq', async () => {
        const filter: FilterExpression = {
          not: { field: 'name', operator: 'eq', value: 'Alice' },
        };
        const page = await provider.queryObjects(tenantA, 'Patient', filter);
        expect(page.items).toHaveLength(4);
      });

      it('NOT with logical AND', async () => {
        const filter: FilterExpression = {
          not: {
            and: [
              { field: 'status', operator: 'eq', value: 'active' },
              { field: 'age', operator: 'gt', value: 26 },
            ],
          },
        };
        const page = await provider.queryObjects(tenantA, 'Patient', filter);
        // NOT(active AND age>26) => includes Bob(active,25), Charlie(inactive,40), Eve(pending,28)
        expect(page.items).toHaveLength(3);
      });
    });

    // ─── Pagination ───

    describe('pagination', () => {
      beforeEach(seedPatients);

      it('limit restricts result count', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient',
          { field: 'name', operator: 'exists', value: true },
          { limit: 2 },
        );
        expect(page.items).toHaveLength(2);
      });

      it('offset skips initial results', async () => {
        const all = await provider.queryObjects(tenantA, 'Patient',
          { field: 'name', operator: 'exists', value: true },
          { orderBy: [{ field: 'name', direction: 'asc' }] },
        );
        const offset = await provider.queryObjects(tenantA, 'Patient',
          { field: 'name', operator: 'exists', value: true },
          { orderBy: [{ field: 'name', direction: 'asc' }], offset: 2 },
        );
        expect(offset.items[0]!.name).toBe(all.items[2]!.name);
      });

      it('limit + offset combination', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient',
          { field: 'name', operator: 'exists', value: true },
          { limit: 2, offset: 1, orderBy: [{ field: 'name', direction: 'asc' }] },
        );
        expect(page.items).toHaveLength(2);
      });

      it('hasNextPage true when more results exist', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient',
          { field: 'name', operator: 'exists', value: true },
          { limit: 2, offset: 0 },
        );
        expect(page.hasNextPage).toBe(true);
      });

      it('hasNextPage false on last page', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient',
          { field: 'name', operator: 'exists', value: true },
          { limit: 10, offset: 0 },
        );
        expect(page.hasNextPage).toBe(false);
      });

      it('totalCount reflects full result set', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient',
          { field: 'name', operator: 'exists', value: true },
          { limit: 2, offset: 0 },
        );
        expect(page.totalCount).toBe(5);
      });
    });

    // ─── Ordering ───

    describe('ordering', () => {
      beforeEach(seedPatients);

      it('orderBy ascending on numeric field', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient',
          { field: 'name', operator: 'exists', value: true },
          { orderBy: [{ field: 'age', direction: 'asc' }] },
        );
        const ages = page.items.map(i => i.age as number);
        for (let i = 1; i < ages.length; i++) {
          expect(ages[i]!).toBeGreaterThanOrEqual(ages[i - 1]!);
        }
      });

      it('orderBy descending on numeric field', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient',
          { field: 'name', operator: 'exists', value: true },
          { orderBy: [{ field: 'age', direction: 'desc' }] },
        );
        const ages = page.items.map(i => i.age as number);
        for (let i = 1; i < ages.length; i++) {
          expect(ages[i]!).toBeLessThanOrEqual(ages[i - 1]!);
        }
      });

      it('orderBy ascending on string field', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient',
          { field: 'name', operator: 'exists', value: true },
          { orderBy: [{ field: 'name', direction: 'asc' }] },
        );
        expect(page.items[0]!.name).toBe('Alice');
        expect(page.items[4]!.name).toBe('Eve');
      });

      it('orderBy with multiple sort criteria', async () => {
        // Create patients with same status but different ages
        const page = await provider.queryObjects(tenantA, 'Patient',
          { field: 'status', operator: 'eq', value: 'active' },
          { orderBy: [{ field: 'status', direction: 'asc' }, { field: 'age', direction: 'asc' }] },
        );
        expect(page.items).toHaveLength(3);
      });

      it('orderBy combined with pagination', async () => {
        const page = await provider.queryObjects(tenantA, 'Patient',
          { field: 'name', operator: 'exists', value: true },
          { orderBy: [{ field: 'age', direction: 'asc' }], limit: 2, offset: 0 },
        );
        expect(page.items).toHaveLength(2);
        expect(page.items[0]!.name).toBe('Bob'); // youngest age=25
      });
    });

    // ─── Soft-delete exclusion in queries ───

    describe('soft-delete exclusion', () => {
      it('excludes soft-deleted from default query', async () => {
        const obj = await provider.createObject(tenantA, 'Patient', { name: 'Deleted' });
        await provider.deleteObject(tenantA, 'Patient', obj._id, 'soft');
        const page = await provider.queryObjects(tenantA, 'Patient', { field: 'name', operator: 'eq', value: 'Deleted' });
        expect(page.items).toHaveLength(0);
      });

      it('includeDeleted true returns soft-deleted', async () => {
        const obj = await provider.createObject(tenantA, 'Patient', { name: 'Deleted2' });
        await provider.deleteObject(tenantA, 'Patient', obj._id, 'soft');
        const page = await provider.queryObjects(tenantA, 'Patient',
          { field: 'name', operator: 'eq', value: 'Deleted2' },
          { includeDeleted: true },
        );
        expect(page.items).toHaveLength(1);
      });

      it('soft-deleted has _deletedAt set', async () => {
        const obj = await provider.createObject(tenantA, 'Patient', { name: 'Deleted3' });
        await provider.deleteObject(tenantA, 'Patient', obj._id, 'soft');
        const page = await provider.queryObjects(tenantA, 'Patient',
          { field: 'name', operator: 'eq', value: 'Deleted3' },
          { includeDeleted: true },
        );
        expect(page.items[0]!._deletedAt).toBeDefined();
      });

      it('includeDeleted false explicitly excludes', async () => {
        const obj = await provider.createObject(tenantA, 'Patient', { name: 'Deleted4' });
        await provider.deleteObject(tenantA, 'Patient', obj._id, 'soft');
        const page = await provider.queryObjects(tenantA, 'Patient',
          { field: 'name', operator: 'eq', value: 'Deleted4' },
          { includeDeleted: false },
        );
        expect(page.items).toHaveLength(0);
      });
    });

    describe('paging by place', () => {
      const all = { and: [] };
      type Order = { field: string; direction: 'asc' | 'desc' }[];
      /** With ties, without values, and with more digits than a number in JavaScript keeps. */
      const ROWS = [
        { status: 'b', duration: 2, price: '12345678901234567890.123456789', startsAt: '2026-01-31T10:00:00.000Z', length: 'PT1H', day: '2026-01-31' },
        { status: 'a', duration: 10, price: '12345678901234567890.123456788', startsAt: '2026-01-31T09:00:00.000Z', length: 'P1D' },
        { status: 'b', price: '9.5', day: '2025-12-31' },
        { duration: 2, startsAt: '1925-01-31T10:00:00.000Z', length: 'PT90M', day: '2026-01-31' },
        { status: 'a', duration: -1, price: '10' },
        {},
        { status: 'c', duration: 2, price: '9.50', startsAt: '2026-01-31T10:00:00.000Z', length: 'PT1H' },
      ];
      const ORDERS: [string, Order][] = [
        ['nothing', []],
        ...(['status', 'duration', 'price', 'startsAt', 'length', 'day', '_updatedAt', '_id'] as const).flatMap((field): [string, Order][] => (
          (['asc', 'desc'] as const).map((direction) => [`${field} ${direction}`, [{ field, direction }]]))),
        ['two fields in different directions', [{ field: 'status', direction: 'desc' }, { field: 'duration', direction: 'asc' }]],
        ['a field that is named twice', [{ field: 'duration', direction: 'asc' }, { field: 'duration', direction: 'desc' }]],
      ];
      let made: string[];
      beforeEach(async () => {
        made = [];
        for (const row of ROWS) made.push((await provider.createObject(tenantA, 'Appointment', row))._id);
      });
      const ids = (page: { items: { _id: string }[] }): string[] => page.items.map((o) => o._id);
      const read = (orderBy: Order, options: object) => provider.queryObjects(tenantA, 'Appointment', all, { orderBy, ...options });

      for (const [name, orderBy] of ORDERS) it(`gives each object once, forwards and backwards, by ${name}`, async () => {
        const whole = ids(await read(orderBy, {}));
        expect([...whole].sort()).toEqual([...made].sort());
        for (const limit of [1, 2, 3, 7]) {
          for (const [edge, backwards] of [['after', false], ['before', true]] as const) {
            const pages: string[][] = [];
            let place: string | undefined;
            for (let more = true; more;) {
              const page = await read(orderBy, { limit, ...(backwards && { fromEnd: true }), ...(place !== undefined && { [edge]: place }) });
              expect([page.items.length > 0, page.places.length]).toEqual([true, page.items.length]);
              pages.push(ids(page));
              place = backwards ? page.places[0] : page.places.at(-1);
              more = page.hasNextPage;
            }
            expect((backwards ? pages.reverse() : pages).flat(), `${edge}, ${limit} at a time`).toEqual(whole);
          }
        }
      });

      it('puts what has no value last, in both directions', async () => {
        for (const direction of ['asc', 'desc'] as const) {
          const { items } = await read([{ field: 'status', direction }], {});
          expect(items.slice(-2).map((o) => o['status'] ?? null)).toEqual([null, null]);
          expect(items.slice(0, 5).map((o) => o['status'])).toEqual(direction === 'asc' ? ['a', 'a', 'b', 'b', 'c'] : ['c', 'b', 'b', 'a', 'a']);
        }
      });

      it('orders by creation if nothing is said, and goes on where it was', async () => {
        const first = await read([], { limit: 3 });
        expect(ids(first)).toEqual(made.slice(0, 3));
        // Neither a change nor a deletion before it moves what comes next, and something new comes at the end.
        await provider.updateObject(tenantA, 'Appointment', made[0]!, { status: 'z' });
        await provider.deleteObject(tenantA, 'Appointment', made[2]!, 'soft');
        const added = (await provider.createObject(tenantA, 'Appointment', {}))._id;
        expect(ids(await read([], { after: first.places[2] }))).toEqual([...made.slice(3), added]);
        expect(ids(await read([], { before: first.places[2] }))).toEqual(made.slice(0, 2));
      });

      it('counts as it is asked to', async () => {
        const total = async (options: object) => (await read([], { limit: 2, ...options })).totalCount;
        expect([await total({}), await total({ count: 'exact' }), await total({ count: 'bounded' }), await total({ count: 'none' })]).toEqual([7, 7, 7, null]);
        // Of all pages, wherever this one begins.
        const { places } = await read([], { limit: 2 });
        expect(await total({ after: places[1] })).toBe(7);
      });

      it('takes a filter with a place', async () => {
        const filter = { field: 'status', operator: 'in' as const, value: ['a', 'b'] };
        const options = { orderBy: [{ field: 'duration', direction: 'asc' as const }], limit: 2 };
        const first = await provider.queryObjects(tenantA, 'Appointment', filter, options);
        const second = await provider.queryObjects(tenantA, 'Appointment', filter, { ...options, after: first.places[1] });
        expect([ids(first), ids(second), second.hasNextPage]).toEqual([[made[4], made[0]], [made[1], made[2]], false]);
      });

      for (const [what, options] of [
        ['what is no place', { after: 'x' }], ['a list of values alone', { after: '["2026-01-31"]' }], ['a place without an ID', { before: '["_createdAt asc, _id asc",null,"x"]' }],
        ['a place and an offset', { offset: 1, after: 'x' }], ['two places', { after: 'x', before: 'x' }],
      ] as const) it(`refuses ${what}`, async () => {
        await expect(read([], options)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      });

      it('refuses a place of another field or direction', async () => {
        const [place] = (await read([{ field: 'status', direction: 'asc' }], { limit: 1 })).places;
        for (const other of [{ field: 'status', direction: 'desc' }, { field: 'day', direction: 'asc' }] as const) {
          await expect(read([other], { after: place })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
        }
      });

      it('orders durations, times and numbers by what they are, and not as text', async () => {
        const order = async (field: string) => ids(await read([{ field, direction: 'asc' }], {})).map((id) => made.indexOf(id));
        expect((await order('length')).slice(0, 4)).toEqual([0, 6, 3, 1]);
        expect((await order('startsAt')).slice(0, 4)).toEqual([3, 1, 0, 6]);
        expect((await order('price')).slice(0, 5)).toEqual([2, 6, 4, 1, 0]);
        expect(await order('_updated_at')).toEqual(await order('_updatedAt'));
        for (const startsAt of ['2030-01-01T10:00:00.000900Z', '2030-01-01T12:00:00.000100+02:00', '2030-01-01T10:00:00Z']) made.push((await provider.createObject(tenantA, 'Appointment', { startsAt }))._id);
        expect((await order('startsAt')).slice(4, 7)).toEqual([9, 8, 7]);
      });

      it('refuses to order by a place on the map, which has no order', async () => {
        await expect(read([{ field: 'place', direction: 'asc' }], {})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      });
    });
  });
}
