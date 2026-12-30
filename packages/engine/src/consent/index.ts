/**
 * Whom a stored object is about, of the people whose consent counts: itself, if it is
 * one of them, and everybody that it refers to in a field. A linked object is read, and
 * asked about, as an object of its own type.
 */
import type { FieldDefinition, ObjectType, ParsedSchema } from '@openfoundry/odl';
import type { ConsentSubject, OntologyObject } from '@openfoundry/spi';

/** The types of people whose consent counts, each with what reads and actions are for. */
export type DataSubjects = ReadonlyMap<string, { readonly purpose: string }>;

/** The fields that hold the ID of somebody whose consent counts. */
export function subjectFields(type: ObjectType, subjects: DataSubjects): FieldDefinition[] {
  return type.fields.filter((f) => subjects.has(f.type.name) && !f.directives.some((d) => d.kind === 'link' || d.kind === 'computed'));
}

/** Whether consent applies to objects of this type at all. */
export function concernsSubjects(type: ObjectType, subjects: DataSubjects): boolean {
  return subjects.has(type.name) || subjectFields(type, subjects).length > 0;
}

/**
 * Everybody whom the object concerns, or undefined if one of them cannot be told: a
 * required field that is empty has somebody behind it. Give it the object as it is stored,
 * since a field that was hidden from the caller still counts.
 */
export function subjectsOf(schema: ParsedSchema, subjects: DataSubjects, object: OntologyObject): ConsentSubject[] | undefined {
  const type = schema.objectTypes.find((t) => t.name === object._type);
  if (!type) return undefined;
  const found: ConsentSubject[] = subjects.has(type.name) ? [{ type: type.name, id: object._id }] : [];
  for (const field of subjectFields(type, subjects)) {
    const value: unknown = object[field.name];
    if (typeof value === 'string' && value !== '') found.push({ type: field.type.name, id: value });
    else if (field.type.nonNull || (value !== undefined && value !== null)) return undefined;
  }
  return found;
}
