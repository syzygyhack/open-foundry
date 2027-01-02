/**
 * What the packs and the deployment say about access, as the checks in PostgreSQL take it.
 */

import { subjectFields } from '@openfoundry/engine';
import type { ObjectType, ParsedSchema } from '@openfoundry/odl';
import { accessTypeName, parseAccessRules } from '@openfoundry/odl';
import type { CompiledPacks } from '@openfoundry/packs';
import type { AccessSql, AccessSqlOptions, PostgresAccess, SubjectSource } from '@openfoundry/storage-postgres';
import { createAccessSql } from '@openfoundry/storage-postgres';

/** What the API asks about access. `PostgresAccess` answers; the names are so that a test can. */
export type Access = Pick<PostgresAccess, 'everyoneMay' | 'standing' | 'consenting' | 'allowing' | 'visible' | 'change' | 'permits' | 'subjects' | 'linked'>;

type People = CompiledPacks['dataSubjects'];

/** Everybody whom an object of this type is about: itself, those whom it refers to, and those to whom a link makes it a record. */
export function subjectsOf(schema: ParsedSchema, type: ObjectType, people: People): SubjectSource[] {
  const links = schema.linkTypes.flatMap(({ name: link, from, to, directives }): SubjectSource[] => {
    const about = directives.find((d) => d.kind === 'linkType')?.aboutSubject;
    if (about === undefined || about === 'NONE') return [];
    // The packs are refused if there is somebody at both ends, or at none.
    const objectIs = people.has(to) ? 'from' : 'to';
    return (objectIs === 'from' ? from : to) === type.name ? [{ kind: 'link', link, objectIs, required: about === 'REQUIRED' }] : [];
  });
  return [
    ...(people.has(type.name) ? [{ kind: 'self' as const }] : []),
    ...subjectFields(type, people).map((f): SubjectSource => ({ kind: 'reference', field: f.name, required: f.type.nonNull })),
    ...links,
  ];
}

/**
 * The checks for these packs. `exemption`: whether the deployment lets those in who have the permission
 * that a pack names for it, without a recorded decision. `everyoneMay` is for development only.
 */
export function accessSqlOf(
  { schema, permissionRules, relations, dataSubjects }: Pick<CompiledPacks, 'schema' | 'permissionRules' | 'relations' | 'dataSubjects'>,
  { exemption, everyoneMay, ...where }: { exemption: boolean; everyoneMay: boolean } & Pick<AccessSqlOptions, 'dataSchema' | 'accessSchema'>,
): AccessSql {
  const people = [...dataSubjects].map(([type, subject]) => [accessTypeName(type), subject] as const);
  return createAccessSql({
    schema, sources: relations, everyoneMay, ...where,
    rules: parseAccessRules(permissionRules),
    consent: {
      subjects: Object.fromEntries(schema.objectTypes.map((type) => [accessTypeName(type.name), subjectsOf(schema, type, dataSubjects)])),
      purposes: Object.fromEntries(people.map(([type, { purpose }]) => [type, purpose])),
      emergencies: people.flatMap(([type, { emergencyAccess }]) => (emergencyAccess === undefined ? [] : [type])),
      ...(exemption && { exemptions: Object.fromEntries(people.flatMap(([type, subject]) => (subject.exemption === undefined ? [] : [[type, subject.exemption]]))) }),
    },
  });
}
