/**
 * Whose consent counts, and which links make an object a record about somebody. A pack has
 * to say both: what is left open would be shown without asking anybody.
 */
import { accessTypeName } from '@openfoundry/odl';
import type { AccessRules, LinkType, ParsedSchema } from '@openfoundry/odl';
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
