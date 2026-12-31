/** What a start of the gateway does with the data when a pack has changed. The gateway itself decides by what is in the database. */

import type { FieldDirective, ParsedSchema, SchemaChange } from '@openfoundry/odl';

/** Types with a column of their own kind. All others, enums and references among them, are texts. */
const NOT_TEXT = new Set(['Int', 'Float', 'Decimal', 'Boolean', 'DateTime', 'Date', 'Time', 'Duration', 'JSON']);
/** Any text can be one of these. All others that are stored as a text mean something of their own. */
const ANY_TEXT = new Set(['String', 'ID', 'Markdown']);
const MANY = { from: ['MANY_TO_MANY', 'ONE_TO_MANY'], to: ['MANY_TO_MANY', 'MANY_TO_ONE'] };

/** `undefined` if the change has nothing to do with what is stored. */
export function atStart(change: SchemaChange, { objectTypes, linkTypes, enums }: ParsedSchema): string | undefined {
  const stored = (type: string): boolean => [...objectTypes, ...linkTypes].some(({ name }) => name === type);
  const isEnum = (type: string): boolean => enums.some(({ name }) => name === type);
  const has = (directives: readonly FieldDirective[] | undefined, kind: string): boolean => directives?.some((d) => d.kind === kind) === true;

  switch (change.kind) {
    case 'type_addition':
      return change.typeKind === 'objectType' || change.typeKind === 'linkType' ? 'made' : undefined;
    case 'type_removal':
      return change.typeKind === 'objectType' || change.typeKind === 'linkType' ? 'no longer in the API; the data stays in the database' : undefined;
    case 'field_removal':
      return stored(change.typeName) ? 'no longer in the API; the data stays in the database' : undefined;
    case 'field_addition': {
      if (!stored(change.typeName)) return undefined;
      const filled = has(change.field.directives, 'default');
      if (change.field.type.nonNull && !filled) return 'refused if there are any objects, as it has no @default';
      if (filled && has(change.field.directives, 'unique')) return 'refused if there are several objects, as all get the same @default';
      return filled ? 'made; objects that are there get the @default' : 'made';
    }
    case 'field_modification': {
      if (!stored(change.typeName)) return undefined;
      const refused: string[] = [];
      const [from, to] = [change.oldType, change.newType];
      if (from && to) {
        const column = (type: string): string => (NOT_TEXT.has(type) ? type : 'text');
        if (from.name === 'Float' && to.name === 'Decimal') refused.push('an object has a number with more than 9 digits after the point, or one from 2^53 on');
        else if (column(from.name) !== column(to.name) && !(from.name === 'Int' && ['Float', 'Decimal'].includes(to.name))) refused.push('any object has a value');
        else if (from.name !== to.name && isEnum(to.name)) refused.push(`an object has a value that ${to.name} does not have`);
        else if (from.name !== to.name && !NOT_TEXT.has(to.name) && !ANY_TEXT.has(to.name)) refused.push('any object has a value');
        if (!from.nonNull && to.nonNull) refused.push('an object has no value');
      }
      if (has(change.newDirectives, 'unique') && !has(change.oldDirectives, 'unique')) refused.push('two objects have the same value');
      return refused.length > 0 ? `refused if ${refused.join(', or ')}` : 'made';
    }
    case 'enum_value_addition':
      return 'made';
    case 'enum_value_removal':
      return 'refused if an object has the value';
    case 'link_modification': {
      if (change.newFrom ?? change.newTo) return 'refused if there are any links';
      const tighter = (['from', 'to'] as const).some((end) => MANY[end].includes(change.oldCardinality ?? '') && !MANY[end].includes(change.newCardinality ?? ''));
      return tighter ? 'refused if an object has more links than that' : 'made';
    }
    default:
      return undefined;
  }
}
