/**
 * Whose consent counts, and which links make an object a record about somebody. A pack has
 * to say both: what is left open would be shown without asking anybody.
 */
import { subjectFields } from '@openfoundry/engine';
import { accessTypeName } from '@openfoundry/odl';
import type { AccessRules, ActionType, FieldDefinition, LinkType, ObjectType, ParsedSchema } from '@openfoundry/odl';
import type { DataSubject } from './types.js';

/** What the rules say of the people of a pack: a permission that they do not have, by its key. */
export function checkSubjectPermissions(type: string, subject: DataSubject, rules: AccessRules): { key: 'exemption' | 'emergencyAccess'; message: string }[] {
  const access = accessTypeName(type);
  const known = [...rules.permissions.get(access)?.keys() ?? []];
  return (['exemption', 'emergencyAccess'] as const).flatMap((key) => {
    const permission = subject[key];
    if (permission === undefined || known.includes(permission)) return [];
    return [{ key, message: `The rules of "${access}" have no permission "${permission}". They have: ${known.join(', ')}.` }];
  });
}

type Subjects = ReadonlyMap<string, DataSubject>;

/** The types of the people whom an object of this type is about: itself, those it refers to, and those it is linked to as a record. */
function peopleBehind(schema: ParsedSchema, type: ObjectType, subjects: Subjects): string[] {
  const linked = schema.linkTypes.flatMap(({ from, to, directives }) => {
    const said = directives.find((d) => d.kind === 'linkType')?.aboutSubject;
    if (said === undefined || said === 'NONE') return [];
    const [person, record] = subjects.has(to) ? [to, from] : [from, to];
    return record === type.name ? [person] : [];
  });
  return [...new Set([...(subjects.has(type.name) ? [type.name] : []), ...subjectFields(type, subjects).map((f) => f.type.name), ...linked])];
}

const NOBODY = 'is about nobody whose consent counts';

/**
 * What is wrong with the parameters that an action uses despite a refusal. `ownerOf` gives
 * the name of the pack that has a type; `pack` is that of the action.
 */
export function checkDespiteRefusal(schema: ParsedSchema, action: ActionType, subjects: Subjects, pack: string, ownerOf: (type: string) => string): { field: string; message: string }[] {
  const wrong = ({ name, type }: FieldDefinition): string | undefined => {
    const object = schema.objectTypes.find((t) => t.name === type.name);
    if (!object) return `"${name}" is no object, so no refusal can stand in the way.`;
    const people = peopleBehind(schema, object, subjects);
    if (people.length === 0) return `"${name}" is a ${type.name}, which ${NOBODY}, so no refusal can stand in the way.`;
    // Whoever asks for the consent of somebody also says when it is not needed.
    const other = people.find((person) => ownerOf(person) !== pack);
    return other && `"${name}" is about a ${other}, and only the pack "${ownerOf(other)}" can say that an action goes on despite the refusal of one.`;
  };
  return action.fields.filter((f) => f.directives.some((d) => d.kind === 'param' && d.despiteRefusal))
    .flatMap((field) => { const message = wrong(field); return message ? [{ field: field.name, message }] : []; });
}

/** What is wrong with the lists of an object type that say what is withheld. */
export function checkShowWithheld(schema: ParsedSchema, { fields }: ObjectType, subjects: Subjects): { field: string; message: string }[] {
  const wrong = ({ name, type, directives }: FieldDefinition): string | undefined => {
    if (!type.isList) return `"${name}" leads to one object, and "showWithheld" is for a list.`;
    const object = schema.objectTypes.find((t) => t.name === type.name);
    if (!object) return `"${name}" gives links, and "showWithheld" is for a list of objects.`;
    if (peopleBehind(schema, object, subjects).length === 0) return `"${name}" leads to a ${type.name}, which ${NOBODY}, so nothing is withheld.`;
    // A list of one tells of whoever it is as much as a single object does.
    const link = directives.find((d) => d.kind === 'link');
    const cardinality = schema.linkTypes.find((l) => l.name === link?.type)?.cardinality;
    const several = link?.direction === 'OUTBOUND' ? ['ONE_TO_MANY', 'MANY_TO_MANY'] : ['MANY_TO_ONE', 'MANY_TO_MANY'];
    if (cardinality && !several.includes(cardinality)) return `"${name}" can hold one object at most, as ${link!.type} is ${cardinality}, and "showWithheld" is for a list of several.`;
    return undefined;
  };
  return fields.filter((f) => f.directives.some((d) => d.kind === 'link' && d.showWithheld))
    .flatMap((field) => { const message = wrong(field); return message ? [{ field: field.name, message }] : []; });
}

/** What is wrong with a link type, given whose consent counts: of a field, or of the type itself. */
export function checkLinkType(schema: ParsedSchema, type: LinkType, subjects: { has(type: string): boolean }): { field?: string; message: string }[] {
  const wrong = wrongAboutSubject(type, subjects);
  return [
    ...(wrong === undefined ? [] : [{ message: wrong }]),
    ...type.fields.filter((f) => schema.objectTypes.some((t) => t.name === f.type.name)).map(({ name, type: { name: to } }) => (
      { field: name, message: `"${name}" is a ${to}. The fields of a link cannot refer to objects; use another link.` }
    )),
  ];
}

function wrongAboutSubject({ name, from, to, directives }: LinkType, subjects: { has(type: string): boolean }): string | undefined {
  const said = directives.find((d) => d.kind === 'linkType')?.aboutSubject;
  const ends = [from, to].filter((end) => subjects.has(end));
  if (ends.length !== 1) {
    return said && `"aboutSubject" is only for a link type with somebody whose consent counts at one end, and ${name} has ${ends.length === 0 ? 'nobody' : 'one at both'}.`;
  }
  if (said) return undefined;
  const [person, other] = subjects.has(to) ? [to, from] : [from, to];
  return `"${name}" leads from a ${from} to a ${to}, and the consent of a ${person} counts. Say whether the ${other} is a record about the ${person}: aboutSubject: NONE, OPTIONAL or REQUIRED.`;
}
