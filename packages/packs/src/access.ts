/**
 * Who may run each action: what the caller needs on every object that is given to it,
 * and the roles that may run it. The gateway checks what is worked out here, and nothing else.
 */
import { accessTypeName } from '@openfoundry/odl';
import type { AccessRules, ActionType, ParsedSchema } from '@openfoundry/odl';
import type { ActionAccess } from './types.js';

export interface AccessProblem {
  action: string;
  /** Without one, the action itself is meant. */
  param?: string;
  message: string;
}

export function accessOf(schema: ParsedSchema, rules: AccessRules): { access: Map<string, ActionAccess>; problems: AccessProblem[] } {
  const problems: AccessProblem[] = [];
  const access = new Map(schema.actionTypes.map((action) => [
    action.name, accessOfAction(schema, rules, action, (message, param) => problems.push({ action: action.name, message, ...(param === undefined ? {} : { param }) })),
  ]));
  return { access, problems };
}

function accessOfAction(schema: ParsedSchema, rules: AccessRules, action: ActionType, say: (message: string, param?: string) => void): ActionAccess {
  const objects: ActionAccess['objects'] = [];
  for (const { name, type, directives } of action.fields) {
    const permission = directives.find((d) => d.kind === 'param')?.permission;
    if (!schema.objectTypes.some((t) => t.name === type.name)) {
      if (permission !== undefined) say(`"${name}" is no object, so nobody can have a permission on it.`, name);
      continue;
    }
    const known = rules.permissions.get(accessTypeName(type.name));
    // A type without rules has been reported.
    if (!known) continue;
    const has = `Its rules have: ${[...known.keys()].join(', ')}.`;
    if (type.isList && !type.listElementNonNull) say(`"${name}" must be [${type.name}!], since none of its objects can be left out.`, name);
    if (permission === undefined) say(`"${name}" is a ${type.name}, so say what the caller needs on it: @param(permission: "..."). ${has}`, name);
    else if (!known.has(permission)) say(`"${name}" has no permission "${permission}". ${has}`, name);
    else objects.push({ param: name, type: accessTypeName(type.name), permission, required: type.nonNull });
  }
  const roles = action.directives.find((d) => d.kind === 'actionType')?.roles;
  const needsObject = action.fields.some((f) => f.type.nonNull && schema.objectTypes.some((t) => t.name === f.type.name));
  if (!roles && !needsObject) say(`"${action.name}" can be run without an object, so say who may run it: @actionType(roles: ["..."]).`);
  return { ...(roles ? { roles } : {}), objects };
}
