/**
 * The statements with which releases up to v0.4.5 made a copy of all objects and links as
 * an Apache AGE graph. Nothing read it. They are not run any more: their text is part of the
 * checksum by which such a database is recognised.
 */

import type { ObjectTypeDefinition, LinkTypeDefinition } from '@openfoundry/spi';

const GRAPH_NAME = 'openfoundry';

/**
 * Generate DDL for AGE extension and graph setup.
 */
function generateGraphSetupDDL(): string[] {
  return [
    `CREATE EXTENSION IF NOT EXISTS age;`,
    `LOAD 'age';`,
    `SET search_path = ag_catalog, "$user", public;`,
    `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM ag_catalog.ag_graph WHERE name = '${GRAPH_NAME}') THEN PERFORM create_graph('${GRAPH_NAME}'); END IF; END $$;`,
  ];
}

/**
 * Generate DDL to create a node label for an ObjectType.
 */
function generateNodeLabelDDL(objectType: ObjectTypeDefinition): string {
  return `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM ag_catalog.ag_label WHERE name = '${objectType.name}' AND graph = (SELECT graphid FROM ag_catalog.ag_graph WHERE name = '${GRAPH_NAME}')) THEN PERFORM create_vlabel('${GRAPH_NAME}', '${objectType.name}'); END IF; END $$;`;
}

/**
 * Generate DDL to create an edge label for a LinkType.
 */
function generateEdgeLabelDDL(linkType: LinkTypeDefinition): string {
  return `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM ag_catalog.ag_label WHERE name = '${linkType.name}' AND graph = (SELECT graphid FROM ag_catalog.ag_graph WHERE name = '${GRAPH_NAME}')) THEN PERFORM create_elabel('${GRAPH_NAME}', '${linkType.name}'); END IF; END $$;`;
}

/**
 * Generate all graph DDL for a complete schema.
 */
export function generateAllGraphDDL(
  objectTypes: ObjectTypeDefinition[],
  linkTypes: LinkTypeDefinition[],
): string[] {
  const statements: string[] = [];

  // Graph setup
  statements.push(...generateGraphSetupDDL());

  // Node labels
  for (const ot of objectTypes) {
    statements.push(generateNodeLabelDDL(ot));
  }

  // Edge labels
  for (const lt of linkTypes) {
    statements.push(generateEdgeLabelDDL(lt));
  }

  return statements;
}
