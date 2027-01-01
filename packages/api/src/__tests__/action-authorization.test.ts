/**
 * What the caller of an action needs: a role, if it names any, and the permission that it
 * states on every object that is given. Nothing else is asked, and nothing is assumed.
 */
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { ActionExecutor } from '@openfoundry/actions';
import { compilePacks, findPacks } from '@openfoundry/packs';
import type { CompiledPacks } from '@openfoundry/packs';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import type { Access } from '../access.js';
import { createSecurityLayer, exemptedTypes } from '../config.js';
import { toOntologySchema } from '../storage-schema.js';

const ROOT = resolve(import.meta.dirname, '../../../..');
const ctx = { tenantId: 't1', actorId: 'u1' };
const actor = (...roles: string[]) => ({ id: 'u1', type: 'user' as const, roles });

/** A security layer over the given grants, recording each check made. */
function layer(access: CompiledPacks['access'], grants: string[]) {
  const checked: string[] = [];
  const standing: Access['standing'] = async (caller, permission, type, ids) => {
    expect(caller).toEqual({ tenantId: 't1', userId: 'u1' });
    const asked = ids.map((id) => [id, `${permission} ${type}:${id}`] as const);
    checked.push(...asked.map(([, text]) => text));
    return new Map(asked.filter(([, text]) => grants.includes(text)).map(([id]) => [id, { is: 'allowed', about: [] }]));
  };
  const all = async (_caller: unknown, _type: string, ids: readonly string[]): Promise<Map<string, []>> => new Map(ids.map((id) => [id, []]));
  return { checked, security: createSecurityLayer({ standing, consenting: all, allowing: all } as unknown as Access, access) };
}

/** Compiled once: each time starts the compiler of rules. */
const shipped = compilePacks(findPacks({ dirs: [resolve(ROOT, 'domain-packs')] }));

describe('authorization of an action', () => {
  const need = (param: string, permission: string, required = true) => ({ param, type: param.replace(/s$/, ''), permission, required });
  const access: CompiledPacks['access'] = new Map([
    ['Label', { objects: [need('doc', 'can_label'), need('tag', 'viewer', false), need('notes', 'editor', false)] }],
    ['Merge', { objects: [need('docs', 'can_merge')] }],
    ['Create', { roles: ['writer', 'admin'], objects: [] }],
    ['Sign', { roles: ['writer'], objects: [need('doc', 'can_sign')] }],
  ]);
  const ask = async (action: string, params: Record<string, unknown>, grants: string[], ...roles: string[]) => {
    const { checked, security } = layer(access, grants);
    const { allowed, reason } = await security.checkPermission(actor(...roles), action, params, ctx);
    return { allowed, reason, checked };
  };

  it('asks for the stated permission on each object that is given', async () => {
    const params = { doc: 'd1', tag: 't1', notes: ['n1', 'n2'], text: 'x' };
    const all = ['can_label doc:d1', 'viewer tag:t1', 'editor note:n1', 'editor note:n2'];
    expect(await ask('Label', params, all)).toEqual({ allowed: true, checked: all });
    for (const [missing, param] of [[0, 'doc'], [1, 'tag'], [3, 'notes']] as const) {
      const { allowed, reason } = await ask('Label', params, all.filter((_, i) => i !== missing));
      expect([allowed, reason]).toEqual([false, `Actor u1 is not authorized to use the ${param.replace(/s$/, '')} given as "${param}"`]);
    }
  });

  it('asks nothing about an optional object that is not given', async () => {
    for (const params of [{ doc: 'd1' }, { doc: 'd1', tag: null, notes: null }, { doc: 'd1', notes: [] }]) {
      expect(await ask('Label', params, ['can_label doc:d1'])).toEqual({ allowed: true, checked: ['can_label doc:d1'] });
    }
  });

  it('asks for each object of a list, also as the first parameter', async () => {
    expect((await ask('Merge', { docs: ['d1', 'd2', 'd1'] }, ['can_merge doc:d1', 'can_merge doc:d2']))).toEqual({ allowed: true, checked: ['can_merge doc:d1', 'can_merge doc:d2', 'can_merge doc:d1'] });
    expect((await ask('Merge', { docs: ['d1', 'd2'] }, ['can_merge doc:d1'])).allowed).toBe(false);
  });

  it.each([
    ['a required object that is missing', 'Label', {}], ['an empty ID', 'Label', { doc: '' }], ['an object in place of an ID', 'Label', { doc: { _id: 'd1' } }],
    ['a required list with nothing in it', 'Merge', { docs: [] }], ['an action that nobody knows', 'Erase', { doc: 'd1' }],
  ])('refuses %s, and asks nobody', async (_name, action, params) => {
    const everything = { includes: () => true } as unknown as string[];
    const { allowed, checked } = await ask(action, params, everything, 'admin');
    expect([allowed, checked]).toEqual([false, []]);
  });

  it('needs one of the roles, and says which', async () => {
    expect(await ask('Create', {}, [], 'reader', 'admin')).toEqual({ allowed: true, checked: [] });
    for (const roles of [[], ['reader'], ['Writer'], ['constructor']]) {
      expect(await ask('Create', {}, [], ...roles)).toEqual({ allowed: false, reason: 'Actor u1 needs one of these roles: writer, admin', checked: [] });
    }
  });

  it('needs the role and the permission, and the role before anything is asked', async () => {
    const grants = ['can_sign doc:d1'];
    expect((await ask('Sign', { doc: 'd1' }, grants, 'writer')).allowed).toBe(true);
    expect((await ask('Sign', { doc: 'd1' }, [], 'writer')).allowed).toBe(false);
    expect(await ask('Sign', { doc: 'd1' }, grants, 'reader')).toMatchObject({ allowed: false, checked: [] });
  });
});

describe('what a caller without the right learns', () => {
  it.each([
    ['no role', actor(), ['can_cancel purchase_order:there', 'can_cancel purchase_order:not-there']],
    ['no permission', actor('procurement_manager'), []],
  ])('is not whether an order exists: %s', async (_name, who, grants) => {
    const { schema, manifests, access } = shipped;
    const storage = new MemoryStorageProvider();
    await storage.applySchema(ctx, toOntologySchema(schema));
    const { _id: supplier } = await storage.createObject(ctx, 'Supplier', { name: 's' });
    const { _id: there } = await storage.createObject(ctx, 'PurchaseOrder', { orderNumber: '1', status: 'DELIVERED', supplier });
    const executor = new ActionExecutor({
      storage, dataSubjects: shipped.dataSubjects, security: layer(access, grants.map((g) => g.replace(':there', `:${there}`))).security, rules: { pathsOf: () => [], evaluate: async () => false },
    });
    const answer = async (order: string) => {
      const { success, errors } = await executor.execute(manifests.get('CancelOrder')!, { order }, who, { requestContext: ctx }, schema);
      return { success, errors };
    };
    const refused = await answer(there);
    expect(refused).toMatchObject({ success: false, errors: [{ code: 'AUTHORIZATION_DENIED' }] });
    expect(await answer('not-there')).toEqual(refused);
    // With the right, it goes on to the rules.
    const entitled = layer(access, [`can_cancel purchase_order:${there}`]).security;
    const { errors } = await new ActionExecutor({ storage, dataSubjects: shipped.dataSubjects, security: entitled, rules: { pathsOf: () => [], evaluate: async () => false } }).execute(manifests.get('CancelOrder')!, { order: there }, actor('procurement_manager'), { requestContext: ctx }, schema);
    expect(errors).toMatchObject([{ code: 'PRECONDITION_FAILED' }]);
  });
});

/**
 * Who may run each shipped action, written by hand: a change here is a change of who may do what.
 * `?` marks an object that may be left out.
 */
describe('the shipped actions', () => {
  const owner = (action: string) => shipped.packs.find((p) => p.actions?.some((file) => file.includes(action.replace(/(?<!^)[A-Z]/g, '-$&').toLowerCase())))?.name;

  it.each<[string, string, Record<string, string>]>([
    ['aml', 'FlagTransaction', { roles: 'compliance_analyst compliance_officer', transaction: 'can_flag', customer: 'viewer' }],
    ['aml', 'OpenCase', { roles: 'compliance_analyst compliance_officer' }],
    ['aml', 'AssignAlertToCase', { roles: 'compliance_analyst compliance_officer', alert: 'can_assign', investigationCase: 'can_review' }],
    ['aml', 'FreezeAccount', { roles: 'compliance_officer bsa_officer', account: 'can_freeze' }],
    ['aml', 'FileReport', { roles: 'compliance_officer bsa_officer', investigationCase: 'can_file_report' }],
    ['aml', 'SubmitReport', { roles: 'bsa_officer', sar: 'can_submit', investigationCase: 'can_close' }],
    ['nhs-acute', 'AdmitPatient', { roles: 'clinician nurse_in_charge admin', patient: 'can_admit', ward: 'viewer', 'bed?': 'editor', consultant: 'viewer' }],
    ['nhs-acute', 'DischargePatient', { roles: 'clinician nurse_in_charge', patient: 'can_discharge' }],
    ['nhs-acute', 'TransferWard', { roles: 'clinician nurse_in_charge', patient: 'can_transfer', toWard: 'viewer', 'toBed?': 'editor' }],
    ['nhs-acute', 'CleanBed', { bed: 'can_clean' }],
    ['nhs-acute', 'RegisterPatient', { roles: 'receptionist clinician nurse_in_charge' }],
    ['supply-chain', 'CreateOrder', { roles: 'procurement_manager supply_chain_admin', supplier: 'can_create', product: 'viewer' }],
    ['supply-chain', 'ShipOrder', { roles: 'logistics_manager supply_chain_admin', order: 'can_ship', origin: 'viewer', destination: 'viewer' }],
    ['supply-chain', 'ReceiveShipment', { roles: 'warehouse_manager logistics_manager supply_chain_admin', shipment: 'can_receive', order: 'viewer', destination: 'viewer', 'product?': 'viewer', 'inventoryRecord?': 'can_adjust' }],
    ['supply-chain', 'CancelOrder', { roles: 'procurement_manager supply_chain_admin', order: 'can_cancel' }],
  ])('%s: %s', (pack, action, expected) => {
    expect(owner(action)).toBe(pack);
    const { roles, objects } = shipped.access.get(action)!;
    expect({
      ...(roles ? { roles: roles.join(' ') } : {}), ...Object.fromEntries(objects.map((o) => [`${o.param}${o.required ? '' : '?'}`, o.permission])),
    }).toEqual(expected);
  });

  it('are all listed above', () => {
    expect(shipped.packs.map((p) => p.types.actionTypes)).toEqual([0, 6, 5, 4]);
    expect(shipped.access.size).toBe(15);
  });
});

describe('the relations between objects of the shipped packs', () => {
  it('are backed by these fields', () => {
    expect(shipped.relations).toEqual({
      'patient.admitted_to': { kind: 'link', link: 'AdmittedTo', objectIs: 'from' },
      'bed.bed_in_ward': { kind: 'link', link: 'BedInWard', objectIs: 'from' },
      'purchase_order.ordered_from': { kind: 'reference', field: 'supplier' },
      'shipment.ships_to': { kind: 'reference', field: 'destination' },
      'inventory_record.at_facility': { kind: 'reference', field: 'facility' },
    });
  });
});

it('in development everybody may use everything, so that one who names nothing that exists is told so', async () => {
  const { schema, manifests, access } = shipped;
  const storage = new MemoryStorageProvider();
  await storage.applySchema(ctx, toOntologySchema(schema));
  const security = createSecurityLayer({ everyoneMay: true } as Access, access);
  const { errors } = await new ActionExecutor({ storage, dataSubjects: shipped.dataSubjects, security, rules: { pathsOf: () => [], evaluate: async () => false } })
    .execute(manifests.get('CancelOrder')!, { order: 'not-there' }, actor('procurement_manager'), { requestContext: ctx }, schema);
  expect(errors).toMatchObject([{ code: 'INVALID_PARAM' }]);
});

describe('an object that an action reaches by itself', () => {
  it('is asked about by its name in the schema', async () => {
    const { security, checked } = layer(new Map(), ['editor BankAccount:a1']);
    const ask = (permission: string, id: string) => security.checkObject!(actor(), permission, 'BankAccount', id, ctx);
    expect([(await ask('editor', 'a1')).allowed, (await ask('editor', 'a2')).allowed, (await ask('viewer', 'a1')).allowed]).toEqual([true, false, false]);
    expect(checked).toHaveLength(3);
  });

  it('needs this permission in the shipped actions', () => {
    const reached = [...shipped.manifests.values()].flatMap(({ action, effects }) => effects.flatMap((e) => (
      e.type === 'updateObject' && e.target.includes('.') ? [`${action} changes ${e.target}: ${e.permission}`]
        : e.type === 'deleteLink' && !(e.filter.from && e.filter.to) ? [`${action} ends ${e.linkType}: ${e.permission}`] : []
    )));
    expect(reached.sort()).toEqual([
      'DischargePatient changes patient.currentBed: none', 'DischargePatient ends AdmittedTo: none', 'DischargePatient ends OccupiesBed: none', 'DischargePatient ends UnderCareOf: none',
      'TransferWard changes patient.currentBed: none', 'TransferWard ends AdmittedTo: none', 'TransferWard ends OccupiesBed: none',
    ]);
  });
});

describe('the exemption from recorded consent', () => {
  it('is that of the shipped packs', () => {
    expect(Object.fromEntries(shipped.dataSubjects)).toMatchObject({ Patient: { purpose: 'DIRECT_CARE', exemption: 'viewer' } });
    expect(exemptedTypes(shipped.dataSubjects)).toEqual(['Patient']);
    expect(exemptedTypes(new Map([['Client', { purpose: 'KYC' }]]))).toEqual([]);
  });

  it('can be that of one type only, since one setting turns it on', () => {
    const both = new Map([['Patient', { purpose: 'DIRECT_CARE', exemption: 'viewer' }], ['Client', { purpose: 'KYC', exemption: 'manager' }]]);
    expect(() => exemptedTypes(both)).toThrow(/CONSENT_DIRECT_CARE_EXEMPTION.*Patient, Client/);
  });
});
