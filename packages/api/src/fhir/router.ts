/**
 * FHIR R4 read-only router (Section 8.3, MVP item 13).
 *
 * Provides a framework-agnostic request handler that maps incoming HTTP
 * requests to FHIR-formatted responses backed by the Ontology Engine.
 *
 * Endpoints:
 *   GET /fhir/Patient/{id}                              → read
 *   GET /fhir/Patient?identifier=nhs-number|value        → search
 *   GET /fhir/Patient?name=value                         → search
 *   GET /fhir/Patient?birthdate=value                    → search
 *   GET /fhir/Encounter?patient=Patient/{id}             → search
 *   GET /fhir/metadata                                   → CapabilityStatement
 *   POST/PUT/DELETE any → 405 Method Not Allowed
 *
 * All endpoints pass through the same security pipeline
 * (auth, authz, consent) as the GraphQL layer.
 */

import { getTraceId } from '@openfoundry/observability';
import { newId, isDay } from '@openfoundry/spi';
import type { OntologyObject, FilterExpression, FieldPredicate } from '@openfoundry/spi';
import { toClientError } from '../client-error.js';
import type { ApiDependencies, AuthenticatedUserInfo } from '../graphql/types.js';
import type {
  FhirResource,
  FhirBundle,
  FhirOperationOutcome,
} from './types.js';
import { ADMISSION_FIELDS, mapPatientToFhir, mapEncounterToFhir, PATIENT_FIELDS } from './mappers.js';
import { logger } from '../logger.js';
import type { Reads } from '../reads/index.js';
import { readsFor } from '../reads/index.js';

// ─── Request / Response types ───

export interface FhirRequest {
  method: string;
  /** Path relative to /fhir/, e.g. "Patient/abc" or "Patient" */
  path: string;
  /** Parsed query string parameters */
  query: Record<string, string>;
  /** Authenticated user from the security pipeline */
  user: AuthenticatedUserInfo;
}

export interface FhirResponse {
  status: number;
  headers: Record<string, string>;
  body: FhirResource | FhirBundle | FhirOperationOutcome | { resourceType: string; [key: string]: unknown };
}

// ─── Configuration ───

export interface FhirRouterConfig {
  deps: ApiDependencies;
  /** Base URL for fullUrl generation in bundles. Defaults to '' */
  baseUrl?: string;
}

// ─── Router factory ───

/**
 * Create a FHIR request handler.
 *
 * Returns a function that routes incoming FHIR requests to the appropriate
 * handler and returns a FHIR-formatted response.
 */
export function createFhirRouter(config: FhirRouterConfig) {
  const { deps, baseUrl = '' } = config;

  return async (req: FhirRequest): Promise<FhirResponse> => {
    // Validate authenticated user exists (SEC-09, API-01)
    if (!req.user || !req.user.id || !req.user.tenantId) {
      return operationOutcome(401, 'login', 'Authentication required');
    }

    // Read-only: reject write methods
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return methodNotAllowed(req.method);
    }

    const segments = req.path.split('/').filter(Boolean);
    const resourceType = segments[0];
    const resourceId = segments[1];

    if (!resourceType) {
      return operationOutcome(400, 'invalid', 'Missing resource type in path');
    }

    switch (resourceType) {
      case 'metadata':
        return handleCapabilityStatement(baseUrl);

      case 'Patient':
        if (resourceId) {
          return handlePatientRead(deps, req, resourceId);
        }
        return handlePatientSearch(deps, req, baseUrl);

      case 'Encounter':
        return handleEncounterSearch(deps, req, baseUrl);

      default:
        return operationOutcome(404, 'not-found', `Resource type '${resourceType}' is not supported`);
    }
  };
}

/** What the caller may read. Permission, consent and hidden fields are decided there. */
const readsOf = (deps: ApiDependencies, { user }: FhirRequest): Reads => readsFor(deps, {
  user, requestContext: { tenantId: user.tenantId, actorId: user.id, traceId: getTraceId() ?? newId() },
});

/** Answers with resources, of which there are `total`. It is left out if nobody counted so far, as FHIR has no null. */
function bundleOf(kind: string, resources: (FhirResource & { id?: string })[], total: number | null, baseUrl: string): FhirResponse {
  const entry = resources.map((resource) => ({ fullUrl: baseUrl ? `${baseUrl}/${kind}/${resource.id}` : undefined, resource }));
  const body: FhirBundle = { resourceType: 'Bundle', type: 'searchset', ...(total !== null && { total }), entry: entry.length > 0 ? entry : undefined };
  return { status: 200, headers: fhirHeaders(), body };
}

/** An error of the platform about what the caller sent or may not do keeps its message; anything else is logged. */
function failed(err: unknown, what: string): FhirResponse {
  const { category, message } = toClientError(err);
  if (category === 'authorization') return operationOutcome(403, 'forbidden', message);
  logger.error({ err: err instanceof Error ? err.message : 'unknown' }, `FHIR ${what} error`);
  return operationOutcome(500, 'exception', 'Internal server error');
}

// ─── Patient handlers ───

async function handlePatientRead(
  deps: ApiDependencies,
  req: FhirRequest,
  id: string,
): Promise<FhirResponse> {
  try {
    const found = await readsOf(deps, req).get('Patient', id, PATIENT_FIELDS);
    switch (found.is) {
      case 'denied': return operationOutcome(403, 'forbidden', `Access denied to Patient ${id}`);
      case 'missing': return operationOutcome(404, 'not-found', `Patient/${id} not found`);
      case 'withheld': return operationOutcome(403, 'forbidden', 'Consent denied for this patient');
      case 'shown': return { status: 200, headers: fhirHeaders(), body: mapPatientToFhir(found.object) };
    }
  } catch (err) {
    return failed(err, 'Patient read');
  }
}

async function handlePatientSearch(
  deps: ApiDependencies,
  req: FhirRequest,
  baseUrl: string,
): Promise<FhirResponse> {
  try {
    const filter = buildPatientFilter(req.query);
    if (!filter) {
      return operationOutcome(400, 'invalid', 'At least one search parameter is required (identifier, name, birthdate)');
    }
    if (req.query['birthdate'] && !isDay(req.query['birthdate'])) {
      return operationOutcome(400, 'invalid', '"birthdate" takes a day such as 1990-05-15');
    }
    const page = await readsOf(deps, req).list('Patient', { filter, offset: 0, limit: 100, given: PATIENT_FIELDS });
    return bundleOf('Patient', page.items.map(({ object }) => mapPatientToFhir(object)), page.total, baseUrl);
  } catch (err) {
    return failed(err, 'Patient search');
  }
}

// ─── Encounter handlers ───

async function handleEncounterSearch(
  deps: ApiDependencies,
  req: FhirRequest,
  baseUrl: string,
): Promise<FhirResponse> {
  try {
    const patientParam = req.query['patient'];
    if (!patientParam) {
      return operationOutcome(400, 'invalid', 'The "patient" search parameter is required for Encounter search');
    }

    // Extract patient ID from "Patient/{id}" format
    const patientId = patientParam.replace(/^Patient\//, '');
    if (!patientId) {
      return operationOutcome(400, 'invalid', 'Invalid patient reference format');
    }

    // The packs have no type for an encounter: an admission is a link from the
    // patient to the ward. One that has ended is a finished encounter.
    const found = await readsOf(deps, req).allLinks('Patient', patientId, 'AdmittedTo', 'outbound', ADMISSION_FIELDS);
    if (found.is === 'denied') return operationOutcome(403, 'forbidden', `Access denied to Patient ${patientId}`);

    // Convert links to OntologyObject-shaped records for the mapper.
    // AdmittedTo link properties: admissionDate, expectedDischarge, reason.
    const encounters = found.links.map((link) => mapEncounterToFhir({
      _tenantId: link._tenantId,
      _type: 'Encounter',
      _id: link._id,
      _version: link._version,
      _createdAt: link._createdAt,
      _updatedAt: link._updatedAt,
      patientId,
      admissionDate: link.admissionDate,
      expectedDischarge: link.expectedDischarge,
      reason: link.reason,
      wardId: link._toId,
      // Derive status: if link is soft-deleted, the patient was discharged
      status: link._deletedAt ? 'DISCHARGED' : 'ACTIVE',
      dischargedAt: link._deletedAt ?? undefined,
    } as OntologyObject, patientId));
    return bundleOf('Encounter', encounters, encounters.length, baseUrl);
  } catch (err) {
    return failed(err, 'Encounter search');
  }
}

// ─── Search filter builders ───

/**
 * Build an SPI FilterExpression from FHIR Patient search parameters.
 *
 * Supported parameters:
 *   - identifier: system|value format (e.g. "nhs-number|1234567890" or full system URI)
 *   - name: string match on name field
 *   - birthdate: exact match on dateOfBirth field
 */
export function buildPatientFilter(
  query: Record<string, string>,
): FilterExpression | null {
  const conditions: FieldPredicate[] = [];

  if (query['identifier']) {
    const identifier = query['identifier'];
    // Format: system|value or just value
    const pipeIndex = identifier.indexOf('|');
    if (pipeIndex >= 0) {
      const value = identifier.substring(pipeIndex + 1);
      conditions.push({ field: 'nhsNumber', operator: 'eq', value });
    } else {
      conditions.push({ field: 'nhsNumber', operator: 'eq', value: identifier });
    }
  }

  if (query['name']) {
    conditions.push({ field: 'name', operator: 'contains', value: query['name'] });
  }

  if (query['birthdate']) {
    conditions.push({ field: 'dateOfBirth', operator: 'eq', value: query['birthdate'] });
  }

  if (conditions.length === 0) return null;
  if (conditions.length === 1) return conditions[0]!;
  return { and: conditions };
}

// ─── Helpers ───

function fhirHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/fhir+json; charset=utf-8',
  };
}

function methodNotAllowed(method: string): FhirResponse {
  return {
    status: 405,
    headers: {
      ...fhirHeaders(),
      Allow: 'GET, HEAD',
    },
    body: {
      resourceType: 'OperationOutcome',
      issue: [
        {
          severity: 'error',
          code: 'not-supported',
          diagnostics: `Method ${method} is not allowed. This FHIR endpoint is read-only.`,
        },
      ],
    },
  };
}

// ─── CapabilityStatement (GET /fhir/metadata) ───

function handleCapabilityStatement(baseUrl: string): FhirResponse {
  return {
    status: 200,
    headers: fhirHeaders(),
    body: {
      resourceType: 'CapabilityStatement',
      id: 'openfoundry',
      status: 'active',
      date: new Date().toISOString().split('T')[0],
      kind: 'instance',
      fhirVersion: '4.0.1',
      format: ['json'],
      implementation: {
        description: 'Open Foundry FHIR R4 read-only facade',
        url: baseUrl || undefined,
      },
      rest: [
        {
          mode: 'server',
          resource: [
            {
              type: 'Patient',
              profile: 'https://fhir.nhs.uk/StructureDefinition/NHSDigital-Patient',
              interaction: [
                { code: 'read' },
                { code: 'search-type' },
              ],
              searchParam: [
                { name: 'identifier', type: 'token' },
                { name: 'name', type: 'string' },
                { name: 'birthdate', type: 'date' },
              ],
            },
            {
              type: 'Encounter',
              profile: 'https://fhir.nhs.uk/StructureDefinition/NHSDigital-Encounter',
              interaction: [
                { code: 'search-type' },
              ],
              searchParam: [
                { name: 'patient', type: 'reference' },
              ],
            },
          ],
        },
      ],
    },
  };
}

function operationOutcome(
  status: number,
  code: string,
  diagnostics: string,
): FhirResponse {
  return {
    status,
    headers: fhirHeaders(),
    body: {
      resourceType: 'OperationOutcome',
      issue: [
        {
          severity: 'error',
          code,
          diagnostics,
        },
      ],
    },
  };
}
