/**
 * Who sees which fields of an object (Section 7.1.3), by the roles that the login of the caller
 * gives. This is apart from who may see the object, which the permission rules say.
 */

import type { FieldPermissionConfig, RedactionResult } from "./types.js";

export class FieldPermissions {
  private readonly configs: ReadonlyMap<string, FieldPermissionConfig>;
  /** For each list of roles: a caller has one for as long as their request lasts. */
  private readonly known = new WeakMap<readonly string[], Map<string, ReadonlySet<string>>>();

  constructor(configs: readonly FieldPermissionConfig[] = []) {
    this.configs = new Map(configs.map((config) => [config.objectType, config]));
  }

  /** The fields that these roles see of a type: those of every role, and those that are always visible. Undefined if nothing is hidden. */
  visible(roles: readonly string[], objectType: string): ReadonlySet<string> | undefined {
    const config = this.configs.get(objectType);
    if (!config) return undefined;
    let types = this.known.get(roles);
    if (!types) this.known.set(roles, types = new Map());
    let fields = types.get(objectType);
    if (!fields) {
      const ofRoles = roles.flatMap((role) => (Object.hasOwn(config.fieldsByRole, role) ? config.fieldsByRole[role]! : []));
      types.set(objectType, fields = new Set([...config.alwaysVisible, ...ofRoles]));
    }
    return fields;
  }

  /** The object with null in the fields that these roles do not see, and their names. Names that start with `_` are of the platform, and stay. */
  redact<T extends Record<string, unknown>>(roles: readonly string[], objectType: string, object: T): RedactionResult<T> {
    const visible = this.visible(roles, objectType);
    if (!visible) return { data: { ...object }, _redactedFields: [] };
    // A copy to the last value: what is done with the answer must not change what was given.
    const data = structuredClone(object) as Record<string, unknown>;
    const _redactedFields = Object.keys(object).filter((name) => !name.startsWith("_") && !visible.has(name));
    for (const name of _redactedFields) data[name] = null;
    return { data: data as T, _redactedFields };
  }
}
