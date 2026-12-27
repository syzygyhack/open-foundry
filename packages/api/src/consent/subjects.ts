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
 */

import type { ObjectType } from '@openfoundry/odl';
import type { DataPurpose, OntologyObject } from '@openfoundry/spi';
import type { ConsentService } from '@openfoundry/security';
import { DEFAULT_CONSENT_PURPOSE, DEFAULT_CONSENT_SUBJECT_TYPES } from '../graphql/types.js';
import type { ApiDependencies } from '../graphql/types.js';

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
}

/**
 * The gate for a type, or undefined when consent does not apply to it (or no
 * consent service is configured). Subjects are read from the stored object,
 * never from the redacted response, so a hidden reference still counts.
 */
export function consentGateFor(
  obj: ObjectType,
  deps: Pick<ApiDependencies, 'consentService' | 'consentSubjectTypes'>,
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

  return {
    async filter(objects, userId, tenantId) {
      const subjects = [...new Set(objects.flatMap((o) => subjectsOf(o) ?? []))];
      const { edges } = await service.filterList(subjects, (id) => id, purpose, userId, tenantId);
      const allowed = new Set(edges);
      return objects.filter((o) => subjectsOf(o)?.every((id) => allowed.has(id)) ?? false);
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
