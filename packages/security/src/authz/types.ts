/**
 * Authorization types for the Open Foundry security layer.
 *
 * Implements ReBAC (Relationship-Based Access Control) via OpenFGA
 * per spec Section 7.1.
 */

/** Permission levels per Section 7.1.2. */
export type PermissionLevel =
  | "schema"   // Which ObjectTypes/properties a role can access
  | "object"   // Which specific instances (derived from graph relationships)
  | "action"   // Which ActionTypes a role can execute
  | "field";   // Which properties are visible per role

/**
 * Who sees which fields of a type (Section 7.1.3). A field that is neither always
 * visible nor listed for a role of the caller is redacted.
 */
export interface FieldPermissionConfig {
  /** The object or link type, as the schema names it. */
  objectType: string;
  /** By the roles that the login of the caller gives. The names have to be the same. */
  fieldsByRole: Record<string, string[]>;
  /** The ID among them, since it is never redacted. */
  alwaysVisible: string[];
}

/** Result of a field-level redaction operation. */
export interface RedactionResult<T extends Record<string, unknown> = Record<string, unknown>> {
  /** The object with redacted fields set to null. */
  data: T;
  /** Names of fields that were redacted due to permissions. */
  _redactedFields: string[];
}

/** Cache key for field-level permission results within a request. */
export interface FieldCacheKey {
  userId: string;
  roleSet: string; // sorted, joined roles
  objectType: string;
}

/** Errors specific to authorization failures. */
export class AuthorizationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "AuthorizationError";
    this.code = code;
  }
}
