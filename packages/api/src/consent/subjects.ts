/**
 * Which records consent applies to, and whose consent (spec Section 7.3.1).
 *
 * Consent belongs to a data subject, not to every object. A type is covered if
 * - it is itself a consent-subject type (`CONSENT_SUBJECT_TYPES`, default
 *   `Patient`): the object is the subject; or
 * - it stores a reference to one in a field (`DischargeRecord.patient`): the
 *   record is about that subject, so that subject's consent decides.
 * Any other type (a ward, a book) has no subject, and authorization alone
 * decides who sees it. `@link` fields do not count: a linked object is read,
 * and checked, as an object of its own type.
 *
 * A link has no consent of its own but says something about both its ends
 * ("admitted to this ward, on this date"), so it needs the consent of a data
 * subject at either one.
 */

import type { ActionType, ObjectType } from '@openfoundry/odl';
import type {
  DataPurpose, FilterExpression, OntologyLink, OntologyObject, RequestContext,
} from '@openfoundry/spi';
import { OpenFoundryError } from '@openfoundry/spi';
import type { ConsentService } from '@openfoundry/security';
import { DEFAULT_CONSENT_PURPOSE, DEFAULT_CONSENT_SUBJECT_TYPES } from '../graphql/types.js';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';
import { STORAGE_QUERY_MAX } from '../consent-pagination.js';

/** Fields of `obj` that store a reference to a consent subject. */
export function consentReferenceFields(
  obj: ObjectType,
  subjectTypes: readonly string[] = DEFAULT_CONSENT_SUBJECT_TYPES,
): string[] {
  return obj.fields
    .filter((f) => subjectTypes.includes(f.type.name)
      && !f.directives.some((d) => d.kind === 'link' || d.kind === 'computed'))
    .map((f) => f.name);
}

/** Applies consent to stored objects of one type. */
export interface ConsentGate {
  /** The objects whose every subject consents, in the order given. */
  filter(objects: OntologyObject[], userId: string, tenantId: string): Promise<OntologyObject[]>;
  /** Whether consent withholds this object. */
  isRestricted(object: OntologyObject, userId: string, tenantId: string): Promise<boolean>;
  /** The same for objects known by ID; one that is not stored is left out. */
  filterIds(ids: string[], userId: string, ctx: RequestContext): Promise<Set<string>>;
  /** The subjects of an object, or undefined if one cannot be identified. */
  subjectsOf(object: OntologyObject): string[] | undefined;
}

type GateDependencies = Pick<ApiDependencies, 'consentService' | 'consentSubjectTypes' | 'objectManager'>;

/** Stored objects by ID, soft-deleted ones included: their subjects still count. */
async function loadByIds(
  type: string, ids: string[], deps: Pick<ApiDependencies, 'objectManager'>, ctx: RequestContext,
): Promise<OntologyObject[]> {
  if (ids.length === 0) return [];
  const page = await deps.objectManager.query(
    type, { field: '_id', operator: 'in', value: ids }, { limit: ids.length, offset: 0, includeDeleted: true }, ctx,
  );
  return page.items;
}

/**
 * The gate for a type, or undefined when consent does not apply to it (or no
 * consent service is configured). Subjects are read from the stored object,
 * never from the redacted response, so a hidden reference still counts.
 */
export function consentGateFor(
  obj: ObjectType,
  deps: GateDependencies,
): ConsentGate | undefined {
  const service: ConsentService | undefined = deps.consentService;
  if (!service) return undefined;
  const subjectTypes = deps.consentSubjectTypes ?? DEFAULT_CONSENT_SUBJECT_TYPES;
  const isSubject = subjectTypes.includes(obj.name);
  const references = consentReferenceFields(obj, subjectTypes);
  if (!isSubject && references.length === 0) return undefined;

  const required = new Set(obj.fields.filter((f) => f.type.nonNull).map((f) => f.name));
  const purpose = DEFAULT_CONSENT_PURPOSE as DataPurpose;

  // Undefined when a subject cannot be identified: the object is then withheld.
  const subjectsOf = (object: OntologyObject): string[] | undefined => {
    const subjects = isSubject ? [object._id] : [];
    for (const name of references) {
      const value = object[name];
      if (value === undefined || value === null) {
        // An optional reference may be unset: no subject. A required one that
        // is missing has a subject, and we cannot tell whose consent to check.
        if (required.has(name)) return undefined;
        continue;
      }
      for (const id of Array.isArray(value) ? value : [value]) subjects.push(String(id));
    }
    return subjects;
  };

  const consenting = async (subjects: string[], userId: string, tenantId: string) =>
    new Set((await service.filterList([...new Set(subjects)], (id) => id, purpose, userId, tenantId)).edges);
  const filter: ConsentGate['filter'] = async (objects, userId, tenantId) => {
    const allowed = await consenting(objects.flatMap((o) => subjectsOf(o) ?? []), userId, tenantId);
    return objects.filter((o) => subjectsOf(o)?.every((id) => allowed.has(id)) ?? false);
  };

  return {
    filter,
    subjectsOf,
    async filterIds(ids, userId, ctx) {
      // With no reference fields the ID is the only subject: nothing to load.
      if (references.length === 0) return consenting(ids, userId, ctx.tenantId);
      const objects = await loadByIds(obj.name, [...new Set(ids)], deps, ctx);
      return new Set((await filter(objects, userId, ctx.tenantId)).map((o) => o._id));
    },
    async isRestricted(object, userId, tenantId) {
      const subjects = subjectsOf(object);
      if (!subjects) return true;
      for (const id of new Set(subjects)) {
        const result = await service.checkSingleObject(object, id, purpose, userId, tenantId);
        if (result._consentRestricted) return true;
      }
      return false;
    },
  };
}

/** The gate for a type by name; undefined also for a type the schema lacks. */
export function consentGateForType(
  typeName: string, deps: GateDependencies & Pick<ApiDependencies, 'schema'>,
): ConsentGate | undefined {
  if (!deps.consentService) return undefined;
  const obj = deps.schema.objectTypes.find((o) => o.name === typeName);
  return obj && consentGateFor(obj, deps);
}

/** The gates at the two ends of a link type, or undefined if neither has one. */
export function linkConsentGates(
  linkTypeName: string, deps: GateDependencies & Pick<ApiDependencies, 'schema'>,
): { from?: ConsentGate; to?: ConsentGate } | undefined {
  if (!deps.consentService) return undefined;
  const linkType = deps.schema.linkTypes.find((l) => l.name === linkTypeName);
  if (!linkType) return undefined;
  const from = consentGateForType(linkType.from, deps);
  const to = consentGateForType(linkType.to, deps);
  return from || to ? { ...(from ? { from } : {}), ...(to ? { to } : {}) } : undefined;
}

/** The links for which every data subject at either end consents. */
export async function filterLinksByConsent(
  links: OntologyLink[],
  gates: { from?: ConsentGate; to?: ConsentGate },
  userId: string,
  ctx: RequestContext,
): Promise<OntologyLink[]> {
  const [from, to] = await Promise.all([
    gates.from?.filterIds(links.map((l) => l._fromId), userId, ctx),
    gates.to?.filterIds(links.map((l) => l._toId), userId, ctx),
  ]);
  return links.filter((l) => (from?.has(l._fromId) ?? true) && (to?.has(l._toId) ?? true));
}

const parentDecisions = new WeakMap<ResolverContext, Map<string, Promise<boolean>>>();

/**
 * Whether the fields that follow links from an object may be resolved. They
 * run even when consent has blanked the object itself, so they must check it
 * again; once per object and request, however many such fields are asked for.
 */
export function mayFollowLinks(obj: ObjectType, id: string, ctx: ResolverContext, deps: ApiDependencies): Promise<boolean> {
  const gate = consentGateFor(obj, deps);
  if (!gate) return Promise.resolve(true);
  let decisions = parentDecisions.get(ctx);
  if (!decisions) parentDecisions.set(ctx, decisions = new Map());
  const key = `${obj.name}:${id}`;
  let decision = decisions.get(key);
  if (!decision) {
    decision = gate.filterIds([id], ctx.user.id, ctx.requestContext).then((allowed) => allowed.has(id));
    decisions.set(key, decision);
  }
  return decision;
}

/**
 * Restrict an aggregate's filter to objects whose subjects consent.
 *
 * Storage cannot see consent, so the matching objects are read and checked
 * first. Past what one query returns, the aggregate is refused: a partial total would look
 * like a real one, and an unchecked one is what consent forbids.
 */
export async function consentingFilter(
  obj: ObjectType,
  filter: FilterExpression,
  ctx: ResolverContext,
  deps: ApiDependencies,
): Promise<FilterExpression> {
  const gate = consentGateFor(obj, deps);
  if (!gate) return filter;
  const { user, requestContext } = ctx;
  const page = await deps.objectManager.query(
    obj.name, filter, { limit: STORAGE_QUERY_MAX, offset: 0 }, requestContext,
  );
  if (page.totalCount > page.items.length) {
    throw new OpenFoundryError({
      code: 'AGGREGATE_TOO_LARGE',
      category: 'validation',
      message: `Consent must be checked for each ${obj.name}, and too many match; `
        + `at most ${STORAGE_QUERY_MAX} can be aggregated. Narrow the filter.`,
    });
  }
  const allowed = await gate.filter(page.items, user.id, requestContext.tenantId);
  return { and: [{ field: '_id', operator: 'in', value: allowed.map((o) => o._id) }, filter] };
}

/**
 * Every data subject an action's object parameters name or refer to, for the
 * consent step. A record whose subject cannot be identified stands for itself:
 * no consent is recorded under its own ID, so the action is refused.
 */
export async function actionConsentSubjects(
  action: ActionType,
  params: Record<string, unknown>,
  ctx: RequestContext,
  deps: ApiDependencies,
): Promise<string[]> {
  const subjectTypes = deps.consentSubjectTypes ?? DEFAULT_CONSENT_SUBJECT_TYPES;
  const subjects = new Set<string>();
  for (const field of action.fields) {
    if (!field.directives.some((d) => d.kind === 'param')) continue;
    const obj = deps.schema.objectTypes.find((o) => o.name === field.type.name);
    const isSubject = subjectTypes.includes(field.type.name);
    // Anything but an ID is refused by the executor before the consent step.
    const value = params[field.name];
    const ids = (field.type.isList && Array.isArray(value) ? value : [value]).filter((v): v is string => typeof v === 'string' && v !== '');
    if (isSubject) for (const id of ids) subjects.add(id);
    if (!obj || consentReferenceFields(obj, subjectTypes).length === 0) continue;
    const gate = consentGateFor(obj, deps);
    if (!gate) continue;
    for (const object of await loadByIds(obj.name, [...new Set(ids)], deps, ctx)) {
      for (const id of gate.subjectsOf(object) ?? [object._id]) subjects.add(id);
    }
  }
  return [...subjects];
}
