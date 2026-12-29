/** What the storage has to know of a schema. */

import type { LinkType, ObjectType, ParsedSchema } from '@openfoundry/odl';
import type { IndexDefinition, LinkTypeDefinition, ObjectTypeDefinition, OntologySchema, PropertyDefinition } from '@openfoundry/spi';

/** Map ODL FieldTypeRef.name to SPI property type (capitalized for pgType compatibility). */
function mapFieldType(typeName: string): string {
  // ODL uses GraphQL scalar names which are already capitalized
  // and match what pgType() expects.
  return typeName;
}

/**
 * Convert a ParsedSchema ObjectType to an SPI ObjectTypeDefinition.
 * Strips the 'id' field (handled by system columns) and extracts indexes.
 */
function convertObjectType(objType: ObjectType): ObjectTypeDefinition {
  const properties: PropertyDefinition[] = [];
  const indexes: IndexDefinition[] = [];

  for (const field of objType.fields) {
    // Skip 'id' — handled as system column _id
    if (field.directives.some(d => d.kind === 'primary')) continue;
    // Skip computed fields — not stored
    if (field.directives.some(d => d.kind === 'computed')) continue;
    // Skip @link virtual fields — resolved at query time
    if (field.directives.some(d => d.kind === 'link')) continue;

    properties.push({
      name: field.name,
      type: mapFieldType(field.type.name),
      required: field.type.nonNull,
    });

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
function convertLinkType(linkType: LinkType): LinkTypeDefinition {
  const properties: PropertyDefinition[] = linkType.fields.map(f => ({
    name: f.name,
    type: mapFieldType(f.type.name),
    required: f.type.nonNull,
  }));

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
  return {
    version: 1,
    objectTypes: parsed.objectTypes.map(convertObjectType),
    linkTypes: parsed.linkTypes.map(convertLinkType),
  };
}
