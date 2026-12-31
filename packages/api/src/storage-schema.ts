/** What the storage has to know of a schema. */

import type { FieldDefinition, LinkType, ObjectType, ParsedSchema } from '@openfoundry/odl';
import type { IndexDefinition, LinkTypeDefinition, ObjectTypeDefinition, OntologySchema, PropertyDefinition } from '@openfoundry/spi';

/** What is stored of a field: its default for objects that are there already, and the values of an enum. */
function propertyOf({ name, type, directives }: FieldDefinition, enums: ReadonlyMap<string, string[]>): PropertyDefinition {
  const given = directives.find((d) => d.kind === 'default');
  const values = enums.get(type.name);
  return { name, type: type.name, required: type.nonNull, ...(given ? { defaultValue: given.value } : {}), ...(values ? { values } : {}) };
}

/**
 * Convert a ParsedSchema ObjectType to an SPI ObjectTypeDefinition.
 * Strips the 'id' field (handled by system columns) and extracts indexes.
 */
function convertObjectType(objType: ObjectType, enums: ReadonlyMap<string, string[]>): ObjectTypeDefinition {
  const properties: PropertyDefinition[] = [];
  const indexes: IndexDefinition[] = [];

  for (const field of objType.fields) {
    // Skip 'id' — handled as system column _id
    if (field.directives.some(d => d.kind === 'primary')) continue;
    // Skip computed fields — not stored
    if (field.directives.some(d => d.kind === 'computed')) continue;
    // Skip @link virtual fields — resolved at query time
    if (field.directives.some(d => d.kind === 'link')) continue;

    properties.push(propertyOf(field, enums));

    // Extract index definitions from directives
    const hasUnique = field.directives.some(d => d.kind === 'unique');
    const hasIndexed = field.directives.some(d => d.kind === 'indexed');
    const hasSearchable = field.directives.some(d => d.kind === 'searchable');

    if (hasUnique) {
      indexes.push({ field: field.name, indexType: 'BTREE', unique: true });
    } else if (hasIndexed) {
      indexes.push({ field: field.name, indexType: 'BTREE' });
    }
    if (hasSearchable) {
      indexes.push({ field: field.name, indexType: 'FULLTEXT' });
    }
  }

  return {
    name: objType.name,
    properties,
    indexes: indexes.length > 0 ? indexes : undefined,
  };
}

/**
 * Convert a ParsedSchema LinkType to an SPI LinkTypeDefinition.
 */
function convertLinkType(linkType: LinkType, enums: ReadonlyMap<string, string[]>): LinkTypeDefinition {
  const properties = linkType.fields.map((field) => propertyOf(field, enums));

  return {
    name: linkType.name,
    fromType: linkType.from,
    toType: linkType.to,
    cardinality: linkType.cardinality,
    properties: properties.length > 0 ? properties : undefined,
  };
}

/**
 * Convert a ParsedSchema to an OntologySchema suitable for storage.applySchema().
 */
export function toOntologySchema(parsed: ParsedSchema): OntologySchema {
  const enums = new Map(parsed.enums.map(({ name, values }) => [name, values.map((v) => v.name)]));
  return {
    version: 1,
    objectTypes: parsed.objectTypes.map((type) => convertObjectType(type, enums)),
    linkTypes: parsed.linkTypes.map((type) => convertLinkType(type, enums)),
  };
}
