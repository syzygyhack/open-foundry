/** Types for the fields that somebody sees of an object (Section 7.1.3). */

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
