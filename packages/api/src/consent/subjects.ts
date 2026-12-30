/**
 * Which records consent applies to, and whose consent (spec Section 7.3.1).
 *
 * Consent belongs to a data subject, not to every object. A type is covered if
 * - it is itself one that a pack names under `dataSubjects`: the object is the
 *   subject; or
 * - it stores a reference to one in a field (`DischargeRecord.patient`): the
 *   record is about that subject, so that subject's consent decides.
 * Any other type (a ward, a book) has no subject, and authorization alone
 * decides who sees it. `@link` fields do not count: a linked object is read,
 * and checked, as an object of its own type.
 *
 * Each type of subject has the purpose that its pack gives it.
 *
 * A link has no consent of its own but says something about both its ends
 * ("admitted to this ward, on this date"), so it needs the consent of a data
 * subject at either one.
 */

import { concernsSubjects, subjectFields, subjectsOf } from '@openfoundry/engine';
import type { ActionType, ObjectType } from '@openfoundry/odl';
import type { ConsentSubject, FilterExpression, OntologyLink, OntologyObject, RequestContext } from '@openfoundry/spi';
import { OpenFoundryError } from '@openfoundry/spi';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';
import { STORAGE_QUERY_MAX } from '../consent-pagination.js';

/** Applies consent to stored objects of one type. */
export interface ConsentGate {
  /** The objects whose every subject consents, in the order given. */
  filter(objects: OntologyObject[], userId: string, tenantId: string): Promise<OntologyObject[]>;
  /** Whether consent withholds this object. */
  isRestricted(object: OntologyObject, userId: string, tenantId: string): Promise<boolean>;
  /** The same for objects known by ID; one that is not stored is left out. */
  filterIds(ids: string[], userId: string, ctx: RequestContext): Promise<Set<string>>;
}

type GateDependencies = Pick<ApiDependencies, 'schema' | 'consentService' | 'dataSubjects' | 'objectManager'>;

/** Stored objects by ID, soft-deleted ones included: their subjects still count. */
async function loadByIds(
  type: string, ids: string[], deps: Pick<ApiDependencies, 'objectManager'>, ctx: RequestContext,
): Promise<OntologyObject[]> {
  const found: OntologyObject[] = [];
  // Storage gives no more than one page, whatever is asked for.
  for (let i = 0; i < ids.length; i += STORAGE_QUERY_MAX) {
    const some = ids.slice(i, i + STORAGE_QUERY_MAX);
    const page = await deps.objectManager.query(
      type, { field: '_id', operator: 'in', value: some }, { limit: some.length, offset: 0, includeDeleted: true }, ctx,
    );
    found.push(...page.items);
  }
  return found;
}

const keyOf = ({ type, id }: ConsentSubject): string => `${type}:${id}`;

/** Those of the subjects who consent, as `keyOf` writes them. Each is asked once, for the purpose of their type. */
async function consenting(subjects: readonly ConsentSubject[], deps: GateDependencies, userId: string, tenantId: string): Promise<Set<string>> {
  const each = [...new Map(subjects.map((s) => [keyOf(s), s])).values()];
  const allowed = await Promise.all([...deps.dataSubjects].map(async ([type, { purpose }]) => {
    const people = each.filter((s) => s.type === type);
    if (people.length === 0) return [];
    const decisions = await deps.consentService!.checkConsentBatch(people, purpose, userId, tenantId);
    return people.filter((_, i) => decisions[i]?.allowed === true).map(keyOf);
  }));
  return new Set(allowed.flat());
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
  if (!deps.consentService || !concernsSubjects(obj, deps.dataSubjects)) return undefined;

  const filter: ConsentGate['filter'] = async (objects, userId, tenantId) => {
    // One whose subjects cannot be told is withheld.
    const about = objects.map((object) => subjectsOf(deps.schema, deps.dataSubjects, object));
    const allowed = await consenting(about.flatMap((subjects) => subjects ?? []), deps, userId, tenantId);
    return objects.filter((_, i) => about[i]?.every((subject) => allowed.has(keyOf(subject))) ?? false);
  };

  return {
    filter,
    async filterIds(ids, userId, ctx) {
      // With no reference fields the object is its only subject: nothing to load.
      if (subjectFields(obj, deps.dataSubjects).length === 0) {
        const allowed = await consenting(ids.map((id) => ({ type: obj.name, id })), deps, userId, ctx.tenantId);
        return new Set(ids.filter((id) => allowed.has(keyOf({ type: obj.name, id }))));
      }
      const objects = await loadByIds(obj.name, [...new Set(ids)], deps, ctx);
      return new Set((await filter(objects, userId, ctx.tenantId)).map((o) => o._id));
    },
    async isRestricted(object, userId, tenantId) {
      return (await filter([object], userId, tenantId)).length === 0;
    },
  };
}

/** The gate for a type by name; undefined also for a type the schema lacks. */
export function consentGateForType(typeName: string, deps: GateDependencies): ConsentGate | undefined {
  if (!deps.consentService) return undefined;
  const obj = deps.schema.objectTypes.find((o) => o.name === typeName);
  return obj && consentGateFor(obj, deps);
}

/** The gates at the two ends of a link type, or undefined if neither has one. */
export function linkConsentGates(linkTypeName: string, deps: GateDependencies): { from?: ConsentGate; to?: ConsentGate } | undefined {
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
 * consent step, or undefined if one of them cannot be told: the action is then
 * refused.
 */
export async function actionConsentSubjects(
  action: ActionType,
  params: Record<string, unknown>,
  ctx: RequestContext,
  deps: ApiDependencies,
): Promise<ConsentSubject[] | undefined> {
  const found: ConsentSubject[] = [];
  for (const field of action.fields) {
    const obj = deps.schema.objectTypes.find((o) => o.name === field.type.name);
    if (!obj) continue;
    // The executor has refused anything but IDs.
    const ids = [params[field.name] ?? []].flat().filter((v): v is string => typeof v === 'string' && v !== '');
    if (deps.dataSubjects.has(obj.name)) found.push(...ids.map((id) => ({ type: obj.name, id })));
    if (subjectFields(obj, deps.dataSubjects).length === 0) continue;
    for (const object of await loadByIds(obj.name, [...new Set(ids)], deps, ctx)) {
      const subjects = subjectsOf(deps.schema, deps.dataSubjects, object);
      if (!subjects) return undefined;
      found.push(...subjects);
    }
  }
  return found;
}
