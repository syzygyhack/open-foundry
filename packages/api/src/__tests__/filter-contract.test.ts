/**
 * Filters and schema errors end to end: generated REST routes and GraphQL
 * resolvers over a real ObjectManager/LinkManager and the memory provider, so
 * what is pinned is what a client sees, not what a mock returns.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { parseOdl } from '@openfoundry/odl';
import type { ParsedSchema } from '@openfoundry/odl';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { ObjectManager, LinkManager, EngineEventEmitter, InMemoryObjectSetStore, ObjectSetManager } from '@openfoundry/engine';
import type { OntologyObject } from '@openfoundry/spi';
import { generateRestRoutes } from '../rest/route-generator.js';
import { generateResolvers } from '../graphql/resolver-generator.js';
import { createGraphQLServer } from '../graphql/server.js';
import { toOntologySchema } from '../storage-schema.js';
import type { RestRequest, RestRoute } from '../rest/types.js';
import type { ApiDependencies, AuthenticatedUserInfo, ResolverContext } from '../graphql/types.js';

const ODL = `
extend schema @namespace(name: "test.filters", version: "0.1.0")

type Patient @objectType {
  id: ID! @primary
  name: String!
  status: String
}

type Ward @objectType {
  id: ID! @primary
  name: String!
}

type Note @objectType {
  id: ID! @primary
  text: String!
  about: Patient!
}

type Badge @objectType {
  _recordId: ID! @primary
  name: String!
  label: String @computed(fn: "badgeLabel")
}

type AdmittedTo @linkType(from: "Patient", to: "Ward", cardinality: MANY_TO_MANY) {
  id: ID! @primary
}
`;

const USER: AuthenticatedUserInfo = {
  id: 'user-1',
  name: 'Tester',
  email: 't@example.org',
  roles: ['clinician'],
  groups: [],
  tenantId: 'tenant-1',
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyBody = any;

describe('filters and schema errors, end to end on the memory provider', () => {
  let parsed: ParsedSchema;
  let deps: ApiDependencies;
  let ctx: ResolverContext;
  let alice: OntologyObject;

  beforeEach(async () => {
    parsed = parseOdl(ODL);
    const storage = new MemoryStorageProvider();
    const requestContext = { tenantId: USER.tenantId, actorId: USER.id, traceId: 'trace-test' };
    await storage.applySchema(requestContext, toOntologySchema(parsed));
    const emitter = new EngineEventEmitter({ publish: async () => undefined } as never);
    const objectManager = new ObjectManager({ storage, schema: parsed, eventEmitter: emitter });
    const linkManager = new LinkManager({ storage, schema: parsed, eventEmitter: emitter });
    deps = {
      schema: parsed,
      dataSubjects: new Map(),
      objectManager,
      linkManager,
      authorizationService: {
        check: vi.fn().mockResolvedValue(true),
        listObjects: vi.fn().mockResolvedValue(['*']),
        getVisibleFields: vi.fn().mockReturnValue(undefined),
        redactFields: vi.fn((_u: string, _r: string[], _t: string, data: Record<string, unknown>) => ({
          data,
          _redactedFields: [],
        })),
        redactFieldsBatch: vi.fn((_u: string, _r: string[], _t: string, objs: Record<string, unknown>[]) =>
          objs.map((data) => ({ data, _redactedFields: [] })),
        ),
        clearFieldCache: vi.fn(),
      },
    } as unknown as ApiDependencies;
    ctx = { requestContext, user: USER, deps };
    alice = await storage.createObject(requestContext, 'Patient', { name: 'Alice', status: 'ACTIVE' });
    await storage.createObject(requestContext, 'Patient', { name: 'Bob', status: 'ACTIVE' });
  });

  function route(method: string, pattern: string): RestRoute {
    const r = generateRestRoutes(parsed, deps).find((x) => x.method === method && x.pattern === pattern);
    if (!r) throw new Error(`no route ${method} ${pattern}`);
    return r;
  }

  function request(overrides: Partial<RestRequest>): RestRequest {
    return { method: 'GET', path: '/', params: {}, query: {}, body: undefined, user: USER, ...overrides };
  }

  it('REST filter[id] finds the object by its primary key', async () => {
    const res = await route('GET', '/api/v1/patients').handler(request({ query: { 'filter[id]': alice._id } }), ctx);
    expect(res.status).toBe(200);
    expect((res.body as AnyBody).data).toHaveLength(1);
  });

  it('GraphQL filter {id: {eq}} finds the object by its primary key', async () => {
    const { resolvers } = generateResolvers(parsed, deps) as AnyBody;
    const conn = await resolvers.Query.patients(undefined, { filter: { id: { eq: alice._id } } }, ctx);
    expect(conn.edges).toHaveLength(1);
    expect(conn.totalCount).toBe(1);
  });

  it('REST aggregate with a filter on the primary field counts the object', async () => {
    const res = await route('POST', '/api/v1/patients/aggregate').handler(
      request({
        method: 'POST',
        body: { fields: [{ field: '*', fn: 'COUNT', alias: 'n' }], filter: { field: 'id', operator: 'eq', value: alice._id } },
      }),
      ctx,
    );
    expect(res.status).toBe(200);
    expect(JSON.stringify((res.body as AnyBody).data)).toContain('"n":1');
  });

  it('REST aggregate orderBy on an output alias spelled like the primary field sorts by the alias', async () => {
    const extra = await deps.objectManager.create('Patient', { name: 'Cy', status: 'DISCHARGED' }, ctx.requestContext);
    expect(extra).toBeTruthy();
    const res = await route('POST', '/api/v1/patients/aggregate').handler(
      request({
        method: 'POST',
        body: {
          fields: [{ field: '*', fn: 'COUNT', alias: 'id' }],
          groupBy: ['status'],
          orderBy: [{ field: 'id', direction: 'asc' }],
        },
      }),
      ctx,
    );
    expect(res.status).toBe(200);
    const groups = JSON.stringify((res.body as AnyBody).data);
    // DISCHARGED (1) sorts before ACTIVE (2), against the order groups are
    // first seen in.
    expect(groups.indexOf('DISCHARGED')).toBeGreaterThan(-1);
    expect(groups.indexOf('DISCHARGED')).toBeLessThan(groups.indexOf('ACTIVE'));
  });

  it('field restrictions are checked on the names the client sent, before the primary-field mapping', async () => {
    (deps.authorizationService.getVisibleFields as ReturnType<typeof vi.fn>).mockReturnValue(new Set(['name', 'status']));
    const res = await route('GET', '/api/v1/patients').handler(request({ query: { 'filter[id]': alice._id } }), ctx);
    expect(res.status).toBe(403);
    const { resolvers } = generateResolvers(parsed, deps) as AnyBody;
    await expect(
      resolvers.Query.patients(undefined, { filter: { id: { eq: alice._id } } }, ctx),
    ).rejects.toMatchObject({ extensions: { openfoundry: { code: 'FORBIDDEN', retryable: false } } });
  });

  describe('saved object sets and field restrictions', () => {
    const savedSet = (over: Record<string, unknown>) => {
      (deps as unknown as Record<string, unknown>)['objectSetManager'] = {
        get: vi.fn(async () => ({
          id: 'set-1',
          name: 'set',
          objectType: 'Patient',
          createdBy: USER.id,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          isPublic: false,
          tenantId: USER.tenantId,
          ...over,
        })),
      };
    };
    const restrict = (...visible: string[]) =>
      (deps.authorizationService.getVisibleFields as ReturnType<typeof vi.fn>).mockReturnValue(new Set(visible));
    const execute = () =>
      route('GET', '/api/v1/object-sets/:id/execute').handler(request({ params: { id: 'set-1' } }), ctx);
    const aggregate = () =>
      route('GET', '/api/v1/object-sets/:id/aggregate').handler(request({ params: { id: 'set-1' } }), ctx);

    it('a saved filter on the primary field finds the object', async () => {
      savedSet({ filter: { field: 'id', operator: 'eq', value: alice._id } });
      const res = await execute();
      expect(res.status).toBe(200);
      expect((res.body as AnyBody).data).toHaveLength(1);
    });

    it('a saved filter or sort on a field the caller cannot see is refused', async () => {
      restrict('name');
      savedSet({ filter: { field: 'id', operator: 'eq', value: alice._id } });
      expect((await execute()).status).toBe(403);
      savedSet({ filter: { field: 'status', operator: 'eq', value: 'ACTIVE' } });
      expect((await execute()).status).toBe(403);
      savedSet({ orderBy: [{ field: 'status', direction: 'asc' }] });
      expect((await execute()).status).toBe(403);
      savedSet({ filter: { field: 'name', operator: 'eq', value: 'Alice' } });
      expect((await execute()).status).toBe(200);
    });

    it('a hidden field cannot be reached by nesting or by its storage name', async () => {
      restrict('name');
      // A node with `field` but no `operator` is a logical node to storage.
      savedSet({ filter: { field: 'name', and: [{ field: 'status', operator: 'eq', value: 'ACTIVE' }] } });
      expect((await execute()).status).toBe(403);
      // _id is the primary field (id) under its storage name.
      savedSet({ filter: { field: '_id', operator: 'eq', value: alice._id } });
      expect((await execute()).status).toBe(403);
      const res = await route('GET', '/api/v1/patients').handler(request({ query: { 'filter[_id]': alice._id } }), ctx);
      expect(res.status).toBe(403);
    });

    it('a primary field named with a leading underscore is not exempt as a system field', async () => {
      restrict('name');
      const badge = await deps.objectManager.create('Badge', { name: 'B' }, ctx.requestContext);
      for (const key of ['filter[_recordId]', 'filter[_id]']) {
        const res = await route('GET', '/api/v1/badges').handler(request({ query: { [key]: badge._id } }), ctx);
        expect(res.status, key).toBe(403);
      }
      const { resolvers } = generateResolvers(parsed, deps) as AnyBody;
      await expect(
        resolvers.Query.badges(undefined, { filter: { _recordId: { eq: badge._id } } }, ctx),
      ).rejects.toBeInstanceOf(Error);
      // System fields stay usable.
      const live = await route('GET', '/api/v1/badges').handler(request({ query: { 'filter[_deleted_at]': '' } }), ctx);
      expect(live.status).not.toBe(403);
    });

    it('search under field restrictions: named fields are checked, default fields are visible text properties', async () => {
      restrict('name');
      const badge = await deps.objectManager.create('Badge', { name: 'Findme' }, ctx.requestContext);
      expect(badge).toBeTruthy();
      for (const f of ['_recordId', '_id']) {
        const res = await route('GET', '/api/v1/badges/search').handler(request({ query: { q: 'x', fields: f } }), ctx);
        expect(res.status, f).toBe(403);
      }
      // No fields named: the visible text properties only (not the primary,
      // which is stored as _id, not as a column).
      const spy = vi.spyOn(deps.objectManager, 'search');
      const res = await route('GET', '/api/v1/badges/search').handler(request({ query: { q: 'Findme' } }), ctx);
      expect(res.status).toBe(200);
      expect(spy.mock.calls[0]![1]).toMatchObject({ fields: ['name'] });
      // Even with the primary visible, it is not a column to search.
      restrict('name', '_recordId');
      await route('GET', '/api/v1/badges/search').handler(request({ query: { q: 'Findme' } }), ctx);
      expect(spy.mock.calls[1]![1]).toMatchObject({ fields: ['name'] });
      restrict('name', 'id');
      await route('GET', '/api/v1/patients/search').handler(request({ query: { q: 'Alice' } }), ctx);
      expect(spy.mock.calls[2]![1]).toMatchObject({ fields: ['name'] });
      // A visible @computed field has no column either.
      restrict('name', 'label');
      await route('GET', '/api/v1/badges/search').handler(request({ query: { q: 'Findme' } }), ctx);
      expect(spy.mock.calls[3]![1]).toMatchObject({ fields: ['name'] });
      spy.mockRestore();
      // GraphQL: a named system field outside the visible set is refused
      // before storage (it would be a text match on a non-text column).
      restrict('name');
      const { resolvers } = generateResolvers(parsed, deps) as AnyBody;
      // Refused as an authorization error (FORBIDDEN, not retryable), as REST
      // answers 403.
      const forbidden = { extensions: { openfoundry: { code: 'FORBIDDEN', retryable: false } } };
      for (const f of ['_version', '_recordId']) {
        await expect(
          resolvers.Query.searchBadges(undefined, { query: 'x', fields: [f] }, ctx),
          f,
        ).rejects.toMatchObject(forbidden);
      }
      await expect(
        resolvers.Query.badges(undefined, { filter: { _recordId: { eq: 'x' } } }, ctx),
      ).rejects.toMatchObject(forbidden);
    });

    it('an aggregate sorted by its own output alias is allowed under field restrictions', async () => {
      restrict('status');
      const res = await route('POST', '/api/v1/patients/aggregate').handler(
        request({
          method: 'POST',
          body: {
            fields: [{ field: '*', fn: 'COUNT', alias: 'total' }],
            groupBy: ['status'],
            orderBy: [{ field: 'total', direction: 'desc' }],
          },
        }),
        ctx,
      );
      expect(res.status).toBe(200);
      savedSet({
        aggregation: {
          fields: [{ field: '*', fn: 'count' }],
          groupBy: ['status'],
          orderBy: [{ field: 'count_*', direction: 'desc' }],
        },
      });
      expect((await aggregate()).status).toBe(200);
    });

    it('an aggregate sorted by a restricted field, or an alias spelled like one, is refused', async () => {
      restrict('status');
      const body = (alias: string, sort: string) => ({
        fields: [{ field: '*', fn: 'COUNT', alias }],
        groupBy: ['status'],
        orderBy: [{ field: sort, direction: 'desc' }],
      });
      const post = (b: unknown) =>
        route('POST', '/api/v1/patients/aggregate').handler(request({ method: 'POST', body: b }), ctx);
      expect((await post(body('total', 'name'))).status).toBe(403);
      expect((await post(body('name', 'name'))).status).toBe(403);
    });
  });

  describe('what a caller asks for is not passed over', () => {
    // Through the schema, as a client does.
    const ask = async (query: string, variables = {}): Promise<AnyBody> => {
      const { server } = createGraphQLServer({ schema: parsed, deps });
      const res = await server.executeOperation({ query, variables }, { contextValue: ctx });
      return (res.body as AnyBody).singleResult;
    };
    const saved = (method: string, body: object, id = '') =>
      route(method, method === 'POST' ? '/api/v1/object-sets' : '/api/v1/object-sets/:id').handler(request({ method, params: { id }, body }), ctx) as Promise<AnyBody>;

    beforeEach(async () => {
      (deps as AnyBody).objectSetManager = new ObjectSetManager(new InMemoryObjectSetStore());
      const bob = (await deps.objectManager.query('Patient', { field: 'name', operator: 'eq', value: 'Bob' }, {}, ctx.requestContext)).items[0]!;
      for (const [text, about] of [['a1', alice._id], ['a2', alice._id], ['b1', bob._id]]) await deps.objectManager.create('Note', { text, about }, ctx.requestContext);
    });

    it('a field that refers to an object is filtered by its ID', async () => {
      const notes = (filter: string) => ask(`{ notes(filter: ${filter}) { totalCount } noteAggregate(filter: ${filter}, fields: [{ field: "*", fn: COUNT, alias: "n" }]) { groups { values } } }`);
      const { data } = await notes(`{ about: { eq: "${alice._id}" } }`);
      expect([data.notes.totalCount, data.noteAggregate.groups[0].values.n]).toEqual([2, 2]);
      expect((await notes('{ about: { in: ["nobody"] } }')).data.notes.totalCount).toBe(0);
      // It was valid, and gave every note.
      expect((await notes('{ about: { id: { eq: "nobody" } } }')).errors[0].message).toMatch(/"IDFilter" not to include unknown field "id"/);
    });

    it('a variable without a value does not find everybody', async () => {
      const query = 'query ($name: String) { patients(filter: { name: { eq: $name } }) { totalCount } }';
      expect((await ask(query, { name: 'Bob' })).data.patients.totalCount).toBe(1);
      const { errors } = await ask(query, { name: null });
      expect(errors[0]).toMatchObject({ message: 'The filter on "name" has no value for "eq".', extensions: { code: 'INVALID_FILTER' } });
      expect((await ask('{ patients(filter: { NOT: { OR: [{ name: { in: null } }] } }) { totalCount } }')).errors[0].message).toMatch(/"in"/);
      // Left out altogether, GraphQL takes the operator away with it.
      expect((await ask(query, {})).errors[0]).toMatchObject({ message: 'The filter on "name" has no condition.', extensions: { code: 'INVALID_FILTER' } });
      // Nothing is asked here.
      expect((await ask('{ patients(filter: { name: null, AND: [] }) { totalCount } }')).data.patients.totalCount).toBe(2);
      expect((await ask('{ patients(filter: { OR: [] }) { totalCount } }')).data.patients.totalCount).toBe(0);
      expect((await ask('{ patients(filter: { OR: [{ name: { eq: "Bob" } }, {}] }) { totalCount } }')).data.patients.totalCount).toBe(2);
      for (const not of ['{}', '{ AND: [] }']) expect((await ask(`{ patients(filter: { NOT: ${not} }) { totalCount } }`)).data.patients.totalCount, not).toBe(0);
    });

    it('a filter in a URL has one plain value', async () => {
      const list = (query: object) => route('GET', '/api/v1/patients').handler(request({ query: query as never }), ctx) as Promise<AnyBody>;
      expect((await list({ filter: { name: 'Bob' } })).body.pagination.totalCount).toBe(1);
      for (const query of [{ filter: { name: { ne: 'Bob' } } }, { filter: { name: ['Bob', 'Alice'] } }, { filter: 'name' }, { 'filter[name][ne]': 'Bob' }]) {
        const res = await list(query);
        expect([res.status, res.body.error?.code], JSON.stringify(query)).toEqual([400, 'INVALID_FILTER']);
      }
      expect((await list({ filter: 'name' })).body.error.message).toBe('A filter names its field: filter[name]=value.');
    });

    it('a saved set keeps to its limit, page by page', async () => {
      const { body } = await saved('POST', { name: 'two', objectType: 'Note', limit: 2, orderBy: [{ field: 'text', direction: 'asc' }] });
      const run = async (query: Record<string, string>) => {
        const res = await route('GET', '/api/v1/object-sets/:id/execute').handler(request({ params: { id: body.data.id }, query }), ctx) as AnyBody;
        return [res.body.data.map((n: { text: string }) => n.text), res.body.pagination.totalCount, res.body.pagination.hasNextPage];
      };
      expect(await run({})).toEqual([['a1', 'a2'], 2, false]);
      expect(await run({ limit: '1' })).toEqual([['a1'], 2, true]);
      expect(await run({ limit: '5', offset: '1' })).toEqual([['a2'], 2, false]);
      expect(await run({ offset: '2' })).toEqual([[], 2, false]);
    });

    it('an aggregate over all objects takes no part that is not a filter', async () => {
      const count = (filter: unknown) => route('POST', '/api/v1/patients/aggregate').handler(request({ method: 'POST', body: { fields: [{ field: '*', fn: 'COUNT' }], filter } }), ctx);
      for (const filter of [{ or: [{ field: 'name', operator: 'eq', value: 'Bob' }, []] }, { and: [null] }, { not: [] }, [], 'Bob', '', false, 0]) expect(await count(filter), JSON.stringify(filter)).toMatchObject({ status: 400, body: { error: { code: 'INVALID_FILTER' } } });
    });

    it('a set saved before with something that is no filter does not give everything', async () => {
      const fields = [{ field: '*', fn: 'COUNT' }];
      const run = async (what: string, set: object) => {
        const { id } = await (deps as AnyBody).objectSetManager.create({ name: 'old', objectType: 'Note', ...set }, ctx.requestContext);
        return route('GET', `/api/v1/object-sets/:id/${what}`).handler(request({ params: { id } }), ctx);
      };
      const refused = { status: 400, body: { error: { code: 'INVALID_FILTER' } } };
      expect(await run('execute', { filter: false })).toMatchObject(refused);
      expect(await run('aggregate', { filter: false, aggregation: { fields } })).toMatchObject(refused);
      expect(await run('aggregate', { aggregation: { fields, filter: false } })).toMatchObject(refused);
      // None at all is not wrong.
      expect(await run('aggregate', { filter: null, aggregation: { fields, filter: null } })).toMatchObject({ status: 200 });
    });

    it('a saved set is refused if it could not be run', async () => {
      const wrong: [object, RegExp][] = [
        [{ objectType: 'Nobody' }, /"Nobody"/], [{ name: ' ' }, /"name"/],
        [{ filter: { field: 'nope', operator: 'eq', value: 1 } }, /nope/], [{ filter: { field: 'text', operator: 'like', value: 1 } }, /like/],
        [{ filter: { or: [{ field: 'text', operator: 'eq', value: 'a1' }, []] } }, /\[\] is not a filter/], [{ filter: { not: null } }, /null is not a filter/], [{ filter: { and: [null] } }, /null is not a filter/],
        [{ orderBy: [{ field: 'nope', direction: 'asc' }] }, /"nope"/], [{ orderBy: [{ field: 'text', direction: 'up' }] }, /"asc" or "desc"/], [{ orderBy: { field: 'text' } }, /"orderBy"/],
        [{ limit: 0 }, /"limit"/], [{ limit: 1.5 }, /"limit"/], [{ limit: '5' }, /"limit"/],
        [{ aggregation: { fields: [] } }, /"aggregation"/], [{ aggregation: { fields: [{ field: 'nope', fn: 'SUM' }] } }, /"nope"/],
        [{ aggregation: { fields: [{ field: '*', fn: 'SUM' }] } }, /"\*"/], [{ aggregation: { fields: [{ field: 'text', fn: 'MEDIAN' }] } }, /MEDIAN/],
        [{ aggregation: { fields: [{ field: '*', fn: 'COUNT' }], groupBy: ['nope'] } }, /"nope"/], [{ aggregation: { fields: [{ field: '*', fn: 'COUNT' }], groupBy: ['id'] } }, /"id"/],
        [{ aggregation: { fields: [{ field: '*', fn: 'COUNT', alias: 'n' }], groupBy: ['about'], orderBy: [{ field: 'text', direction: 'asc' }] } }, /"text".*about, n/],
        [{ aggregation: { fields: [{ field: '*', fn: 'COUNT' }], filter: { field: 'nope', operator: 'eq', value: 1 } } }, /nope/],
      ];
      const good = { name: 'good', objectType: 'Note', filter: { field: 'id', operator: 'eq', value: 'x' }, orderBy: [{ field: 'id', direction: 'desc' }, { field: '_createdAt', direction: 'asc' }], limit: null, aggregation: { fields: [{ field: '*', fn: 'COUNT' }], groupBy: ['about'], orderBy: [{ field: 'COUNT_*', direction: 'desc' }] } };
      const { status, body: { data: { id } } } = await saved('POST', good);
      expect(status).toBe(201);
      for (const [change, message] of wrong) {
        const refused = { status: 400, body: { error: { category: 'validation', message: expect.stringMatching(message) } } };
        expect(await saved('POST', { ...good, ...change }), JSON.stringify(change)).toMatchObject(refused);
        if (!('objectType' in change)) expect(await saved('PUT', change, id), JSON.stringify(change)).toMatchObject(refused);
      }
      expect((await saved('PUT', { limit: 3 }, id)).body.data.limit).toBe(3);
      expect((await ask('mutation { createObjectSet(input: { name: "x", objectType: "Note", limit: 0 }) { id } }')).errors[0].message).toMatch(/"limit"/);
      expect((await ask(`mutation { updateObjectSet(id: "${id}", input: { limit: 0 }) { id } }`)).errors[0].message).toMatch(/"limit"/);
    });
  });

  it('REST filter on an undeclared field is 400 INVALID_FILTER, not retryable', async () => {
    const res = await route('GET', '/api/v1/patients').handler(request({ query: { 'filter[nope]': 'x' } }), ctx);
    expect(res.status).toBe(400);
    const error = (res.body as AnyBody).error;
    expect(error.code).toBe('INVALID_FILTER');
    expect(error.retryable).toBe(false);
  });

  it('REST links of an undeclared link type is 404 TYPE_NOT_FOUND', async () => {
    const res = await route('GET', '/api/v1/patients/:id/links/:linkType').handler(
      request({ params: { id: alice._id, linkType: 'NoSuchLink' } }),
      ctx,
    );
    expect(res.status).toBe(404);
    const error = (res.body as AnyBody).error;
    expect(error.code).toBe('TYPE_NOT_FOUND');
    expect(error.retryable).toBe(false);
  });
});
