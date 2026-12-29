/**
 * ODL Validator result types.
 */

export type ValidationSeverity = 'error';

export interface ValidationIssue {
  /** An error prevents the schema from being applied. There are no others: nobody read them. */
  severity: ValidationSeverity;
  /** Machine-readable error code (e.g., 'MISSING_PRIMARY'). */
  code: string;
  /** Human-readable description. */
  message: string;
  /** The type name where the issue was found. */
  typeName?: string;
  /** The field name where the issue was found. */
  fieldName?: string;
}

export interface ValidationResult {
  /** true if there are no errors. */
  valid: boolean;
  /** Issues that prevent the schema from being applied. */
  errors: ValidationIssue[];
}
