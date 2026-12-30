/** OpenFGA relation body — one of direct, computed, tuple-to-userset, or union. */
export interface FgaRelationBody {
  this?: Record<string, never>;
  computedUserset?: { relation: string };
  tupleToUserset?: { tupleset: { relation: string }; computedUserset: { relation: string } };
  union?: { child: FgaRelationBody[] };
}

/** Single type definition in the OpenFGA authorization model JSON. */
export interface FgaTypeDef {
  type: string;
  relations?: Record<string, FgaRelationBody>;
  metadata?: {
    relations: Record<string, { directly_related_user_types: Array<{ type: string }> }>;
  };
}

/** OpenFGA authorization model JSON accepted by the REST API. */
export interface FgaAuthorizationModel {
  schema_version: string;
  type_definitions: FgaTypeDef[];
}

/**
 * Convert OpenFGA DSL (schema 1.1) to the JSON format accepted by the
 * OpenFGA REST API POST /stores/{id}/authorization-models.
 *
 * Handles: direct types [user], computed usersets (derived), tuple-to-userset
 * (from), and union (or) relations.
 */
export function fgaDslToJson(dsl: string): FgaAuthorizationModel {
  const typeDefs: FgaTypeDef[] = [];
  const lines = dsl.split('\n');
  let currentType: string | null = null;
  let relations: Record<string, FgaRelationBody> = {};
  let metadata: Record<string, { directly_related_user_types: Array<{ type: string }> }> = {};

  function flushType() {
    if (currentType !== null) {
      const def: FgaTypeDef = { type: currentType };
      if (Object.keys(relations).length > 0) {
        def.relations = relations;
        const metaRelations: Record<string, { directly_related_user_types: Array<{ type: string }> }> = {};
        for (const [rel, types] of Object.entries(metadata)) {
          if (types.directly_related_user_types.length > 0) {
            metaRelations[rel] = types;
          }
        }
        if (Object.keys(metaRelations).length > 0) {
          def.metadata = { relations: metaRelations };
        }
      }
      typeDefs.push(def);
    }
    relations = {};
    metadata = {};
  }

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('model') || trimmed.startsWith('schema')) continue;

    const typeMatch = trimmed.match(/^type\s+(\w+)$/);
    if (typeMatch) {
      flushType();
      currentType = typeMatch[1]!;
      continue;
    }

    if (trimmed === 'relations') continue;

    const defineMatch = trimmed.match(/^define\s+(\w+):\s*(.+)$/);
    if (defineMatch && currentType) {
      const relName = defineMatch[1]!;
      const body = defineMatch[2]!.trim();
      metadata[relName] = { directly_related_user_types: [] };

      // Parse the relation body
      const parts = body.split(/\s+or\s+/);
      if (parts.length === 1) {
        const single = parts[0]!.trim();
        const directMatch = single.match(/^\[(\w+)]$/);
        const fromMatch = single.match(/^(\w+)\s+from\s+(\w+)$/);

        if (directMatch) {
          // Direct assignment: [user]
          relations[relName] = { this: {} };
          metadata[relName]!.directly_related_user_types.push({ type: directMatch[1]! });
        } else if (fromMatch) {
          // Tuple-to-userset: viewer from admitted_to
          relations[relName] = {
            tupleToUserset: {
              tupleset: { relation: fromMatch[2]! },
              computedUserset: { relation: fromMatch[1]! },
            },
          };
        } else {
          // Computed userset: assigned
          relations[relName] = { computedUserset: { relation: single } };
        }
      } else {
        // Union of multiple parts
        const children: FgaRelationBody[] = [];
        for (const part of parts) {
          const p = part.trim();
          const directMatch = p.match(/^\[(\w+)]$/);
          const fromMatch = p.match(/^(\w+)\s+from\s+(\w+)$/);

          if (directMatch) {
            children.push({ this: {} });
            metadata[relName]!.directly_related_user_types.push({ type: directMatch[1]! });
          } else if (fromMatch) {
            children.push({
              tupleToUserset: {
                tupleset: { relation: fromMatch[2]! },
                computedUserset: { relation: fromMatch[1]! },
              },
            });
          } else {
            children.push({ computedUserset: { relation: p } });
          }
        }
        relations[relName] = { union: { child: children } };
      }
    }
  }
  flushType();

  return { schema_version: '1.1', type_definitions: typeDefs };
}
