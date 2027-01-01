import { getDirectiveValues, GraphQLIncludeDirective, GraphQLSkipDirective, Kind } from 'graphql';
import type { FieldNode, GraphQLResolveInfo, SelectionSetNode } from 'graphql';
import type { Given } from '../reads/index.js';

type Info = Pick<GraphQLResolveInfo, 'fieldNodes' | 'fragments' | 'variableValues'>;

/** The fields that a query asks for directly in these selections, through fragments too, without what `@skip` and `@include` leave out. */
function fieldsIn(sets: readonly SelectionSetNode[], { fragments, variableValues }: Info): FieldNode[] {
  const wanted = (node: SelectionSetNode['selections'][number]): boolean => (
    getDirectiveValues(GraphQLSkipDirective, node, variableValues)?.['if'] !== true && getDirectiveValues(GraphQLIncludeDirective, node, variableValues)?.['if'] !== false
  );
  const within = (set: SelectionSetNode): FieldNode[] => set.selections.filter(wanted).flatMap((node) => {
    if (node.kind === Kind.FIELD) return [node];
    return within(node.kind === Kind.INLINE_FRAGMENT ? node.selectionSet : fragments[node.name.value]!.selectionSet);
  });
  return sets.flatMap(within);
}

/** Which fields of an object the answer will have. `path` leads from the field that is resolved to the object, such as `edges`, `node`. */
export function selected(info: Info | undefined, ...path: string[]): Given {
  // Called by something else than a query, which gets all.
  if (!info) return 'all';
  const below = (nodes: readonly FieldNode[]): SelectionSetNode[] => nodes.flatMap((node) => node.selectionSet ?? []);
  let sets = below(info.fieldNodes);
  for (const step of path) sets = below(fieldsIn(sets, info).filter(({ name }) => name.value === step));
  const names = new Set(fieldsIn(sets, info).map(({ name }) => name.value).filter((name) => name !== '__typename'));
  return names.size === 0 ? 'none' : [...names];
}
