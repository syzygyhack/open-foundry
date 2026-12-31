import type { ObjectType } from './parser/types.js';

/** `Facilities` for `Facility`. A type can say otherwise: `@objectType(plural: "StaffMembers")`. */
export function pluralOf(name: string): string {
  if (/[^aeiou]y$/i.test(name)) return `${name.slice(0, -1)}ies`;
  return /(s|x|z|ch|sh)$/i.test(name) ? `${name}es` : `${name}s`;
}

/** What the API calls several objects of a type: `Facilities`, and `facilities` where a small letter begins. */
export function pluralNames({ name, directives }: Pick<ObjectType, 'name' | 'directives'>): { Many: string; many: string } {
  const Many = directives.flatMap((d) => (d.kind === 'objectType' && d.plural ? [d.plural] : []))[0] ?? pluralOf(name);
  return { Many, many: Many.charAt(0).toLowerCase() + Many.slice(1) };
}
