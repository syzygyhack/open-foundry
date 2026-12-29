/**
 * An action's permission is defined on its first object parameter. Every other
 * object passed to it must be one the caller may view.
 */
import { describe, expect, it } from 'vitest';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseOdl } from '@openfoundry/odl';
import { AuthorizationService } from '@openfoundry/security';
import type { OpenFgaClientInterface } from '@openfoundry/security';
import { createSecurityLayer, deriveActionAuthzMappings } from '../config.js';
import { compilePacks, findPacks } from '@openfoundry/packs';

const PACKS = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'domain-packs');
const ctx = { tenantId: 't1', actorId: 'u1' };
const user = { id: 'u1', type: 'user' as const, roles: [] };

/** A security layer over the given grants, recording each check made. */
function layer(schema: Parameters<typeof deriveActionAuthzMappings>[0], grants: string[]) {
  const checked: string[] = [];
  const client = {
    check: async (b: { relation: string; object: string }) => {
      checked.push(`${b.relation} ${b.object}`);
      return { allowed: grants.includes(`${b.relation} ${b.object}`) };
    },
  } as unknown as OpenFgaClientInterface;
  return { checked, security: createSecurityLayer(new AuthorizationService(client), deriveActionAuthzMappings(schema)) };
}

describe('authorization of the objects passed to an action', () => {
  it('refuses SubmitReport on a case the caller cannot view', async () => {
    const { schema: parsed } = compilePacks(findPacks({ dirs: [PACKS], names: ['aml'] }));
    const params = { sar: 's1', investigationCase: 'c1' };

    const without = layer(parsed, ['can_submit suspicious_activity_report:s1']);
    const denied = await without.security.checkPermission(user, 'SubmitReport', params, ctx);
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toContain('investigationCase');
    expect(without.checked).toContain('viewer case:c1');

    const withView = layer(parsed, ['can_submit suspicious_activity_report:s1', 'viewer case:c1']);
    expect((await withView.security.checkPermission(user, 'SubmitReport', params, ctx)).allowed).toBe(true);
  });

  it('still needs the action\'s own permission on the first object', async () => {
    const { schema: parsed } = compilePacks(findPacks({ dirs: [PACKS], names: ['aml'] }));
    const { security } = layer(parsed, ['viewer suspicious_activity_report:s1', 'viewer case:c1']);
    const r = await security.checkPermission(user, 'SubmitReport', { sar: 's1', investigationCase: 'c1' }, ctx);
    expect(r.allowed).toBe(false);
  });

  it('checks each object in a list, and ignores an optional one not given', async () => {
    const schema = parseOdl(`
extend schema @namespace(name: "test", version: "0.1.0")
type Doc @objectType { id: ID! @primary }
type Tag @objectType { id: ID! @primary }
type LabelDoc @actionType {
  doc: Doc! @param
  tags: [Tag!] @param
}`);
    const relation = deriveActionAuthzMappings(schema).get('LabelDoc')!.relation;
    const { security } = layer(schema, [`${relation} doc:d1`, 'viewer tag:t1']);
    const allowed = async (params: Record<string, unknown>) =>
      (await security.checkPermission(user, 'LabelDoc', { doc: 'd1', ...params }, ctx)).allowed;
    expect(await allowed({})).toBe(true);
    expect(await allowed({ tags: ['t1'] })).toBe(true);
    expect(await allowed({ tags: ['t1', 't2'] })).toBe(false);
    expect(await allowed({ tags: [{ _id: 't1' }] })).toBe(false);
  });
});
