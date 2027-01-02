/**
 * FDP/CDM read-only projection router (Stage 1 item S1.0).
 *
 * Emits the Open Foundry operational ontology in CDM shape, driven by the
 * mapping profile. Read-only; passes through the same auth / redaction /
 * consent pipeline as the FHIR and GraphQL layers.
 *
 * Endpoints (addressed by Open Foundry source type for unambiguous routing;
 * each record's `resourceType` carries the CDM resource name):
 *   GET /api/v1/cdm/metadata                  → profile + compatibility matrix + gap register
 *   GET /api/v1/cdm/{SourceType}              → list projection (object-kind)
 *   GET /api/v1/cdm/{SourceType}/{id}         → single projection (object-kind)
 *   GET /api/v1/cdm/{SourceType}/export       → dataset export (object-kind), ?format=ndjson|csv
 *   GET /api/v1/cdm/Encounter?patient={id}    → admission projection (link-kind, via AdmittedTo)
 */

import { getTraceId } from '@openfoundry/observability';
import { newId, ERROR_CODES } from '@openfoundry/spi';
import { STORAGE_QUERY_MAX } from '../utils.js';
import type { ApiDependencies, AuthenticatedUserInfo, ResolverContext } from '../graphql/types.js';
import { logger } from '../logger.js';
import { createRestErrorResponse } from '../rest/errors.js';
import { readsFor } from '../reads/index.js';
import { NHS_ACUTE_CDM_PROFILE } from './profile.js';
import { projectToCdm, findMappingBySourceType } from './mappers.js';
import type { CdmRecord, CdmResourceMapping } from './types.js';

export interface CdmRequest {
  method: string;
  /** Path relative to /api/v1/cdm/, e.g. "Patient/abc" or "Patient". */
  path: string;
  query: Record<string, string>;
  /** Authenticated user; undefined for the public metadata endpoint. */
  user?: AuthenticatedUserInfo;
}

export interface CdmResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export interface CdmRouterConfig {
  deps: ApiDependencies;
}

const QUERY_LIMIT = 100;
/**
 * Row cap for dataset export: the most storage returns for one query. Larger
 * sets are truncated to this many rows and the response flags truncation
 * (X-CDM-Export-Truncated). A paged/streaming export would be needed to lift
 * the cap.
 */
const EXPORT_LIMIT = STORAGE_QUERY_MAX;

/** Export formats supported by the dataset-export route. */
const EXPORT_FORMATS = ['ndjson', 'csv'] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];

function jsonHeaders(): Record<string, string> {
  return { 'Content-Type': 'application/json; charset=utf-8' };
}

const CODES = { 400: 'VALIDATION_ERROR', 401: 'UNAUTHENTICATED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 405: 'INVALID_OPERATION', 500: 'INTERNAL_ERROR' } as const;

function error(status: keyof typeof CODES, message: string, code: keyof typeof ERROR_CODES = CODES[status]): CdmResponse {
  const { body } = createRestErrorResponse({ code, category: ERROR_CODES[code], message, retryable: status === 500 });
  return { status, headers: jsonHeaders(), body };
}

/** Object-kind source types exposed via list/by-id routes. */
export const OBJECT_SOURCE_TYPES = NHS_ACUTE_CDM_PROFILE.resources
  .filter(r => r.sourceKind === 'object')
  .map(r => r.sourceType);

/**
 * Build the public CDM metadata body (profile + compatibility matrix + gap
 * register). Shared by the REST router and the GraphQL cdmMetadata resolver.
 */
export function buildCdmMetadata(): Record<string, unknown> {
  const profile = NHS_ACUTE_CDM_PROFILE;
  return {
    profileVersion: profile.profileVersion,
    cdmVersion: profile.cdmVersion,
    cdmStatus: profile.cdmStatus,
    subset: profile.subset,
    resources: profile.resources.map(r => ({
      cdmResource: r.cdmResource,
      sourceType: r.sourceType,
      sourceKind: r.sourceKind,
      note: r.note,
      fields: r.fields,
    })),
    gaps: profile.gaps,
  };
}

export function createCdmRouter(config: CdmRouterConfig) {
  const { deps } = config;

  return async (req: CdmRequest): Promise<CdmResponse> => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return error(405, 'The CDM projection is read-only.');
    }

    const segments = req.path.split('/').filter(Boolean);
    const head = segments[0];
    const id = segments[1];

    if (!head) {
      return error(400, 'Missing CDM resource in path.');
    }

    // Public metadata: profile, compatibility matrix, gap register.
    if (head === 'metadata') {
      return {
        status: 200,
        headers: jsonHeaders(),
        body: buildCdmMetadata(),
      };
    }

    // All data endpoints require authentication.
    if (!req.user || !req.user.id || !req.user.tenantId) {
      return error(401, 'Authentication required.');
    }

    // Encounter is link-kind (derived from AdmittedTo), addressed by ?patient.
    if (head === 'Encounter') {
      return handleEncounterSearch(deps, req, callerOf(req.user));
    }

    // Object-kind resources.
    if (!OBJECT_SOURCE_TYPES.includes(head)) {
      return error(404, `CDM source type '${head}' is not exposed. Known: ${OBJECT_SOURCE_TYPES.join(', ')}, Encounter.`);
    }

    // Dataset export: GET /cdm/{SourceType}/export?format=ndjson|csv
    if (id === 'export') {
      const requested = (req.query['format'] ?? 'ndjson').toLowerCase();
      if (!EXPORT_FORMATS.includes(requested as ExportFormat)) {
        return error(400, `Unsupported export format '${requested}'. Use one of: ${EXPORT_FORMATS.join(', ')}.`);
      }
      return handleObjectExport(deps, callerOf(req.user), head, requested as ExportFormat);
    }

    return id
      ? handleObjectRead(deps, callerOf(req.user), head, id)
      : handleObjectList(deps, callerOf(req.user), head);
  };
}

/** Who asks, in which request. Those of GraphQL have theirs. */
type Caller = Pick<ResolverContext, 'user' | 'requestContext'>;
const callerOf = (user: AuthenticatedUserInfo): Caller => ({ user, requestContext: { tenantId: user.tenantId, actorId: user.id, traceId: getTraceId() ?? newId() } });

/** The fields that a projection takes from the source. */
const fieldsOf = ({ fields }: CdmResourceMapping): string[] => fields.map(({ sourceField }) => sourceField);

export async function handleObjectRead(
  deps: ApiDependencies,
  caller: Caller,
  sourceType: string,
  id: string,
): Promise<CdmResponse> {
  try {
    const found = await readsFor(deps, caller).get(sourceType, id, fieldsOf(findMappingBySourceType(NHS_ACUTE_CDM_PROFILE, sourceType)!));
    if (found.is === 'denied') return error(403, `Access denied to ${sourceType} ${id}`);
    if (found.is === 'missing') return error(404, `${sourceType}/${id} not found`);
    if (found.is === 'withheld') return error(403, 'Consent denied for this record.', 'CONSENT_DENIED');

    const mapping = findMappingBySourceType(NHS_ACUTE_CDM_PROFILE, sourceType)!;
    const record = projectToCdm(found.object, mapping, NHS_ACUTE_CDM_PROFILE);
    return { status: 200, headers: jsonHeaders(), body: record };
  } catch (err) {
    logger.error({ err: err instanceof Error ? err.message : 'unknown' }, 'CDM object read error');
    return error(500, 'Internal server error');
  }
}

/**
 * Result of {@link collectObjectRecords}. `capped`: there are more records that the
 * user may see, so that callers can say so and not pass a part for the whole.
 */
interface CollectedRecords {
  records: CdmRecord[];
  capped: boolean;
}

/**
 * Fetch the authorised, redacted, consent-filtered, CDM-projected records for an
 * object-kind source type. Shared by the list and export routes.
 *
 * Consent decides before the page is cut: a record that is withheld takes no place
 * on it, and `capped` does not count it.
 */
async function collectObjectRecords(
  deps: ApiDependencies,
  caller: Caller,
  sourceType: string,
  limit: number,
  isExport = false,
): Promise<CollectedRecords> {
  const mapping = findMappingBySourceType(NHS_ACUTE_CDM_PROFILE, sourceType)!;
  const page = await readsFor(deps, caller).list(sourceType, { offset: 0, limit, given: fieldsOf(mapping), isExport, count: false });
  return { records: page.items.map(({ object }) => projectToCdm(object, mapping, NHS_ACUTE_CDM_PROFILE)), capped: page.more };
}

export async function handleObjectList(
  deps: ApiDependencies,
  caller: Caller,
  sourceType: string,
): Promise<CdmResponse> {
  try {
    const mapping = findMappingBySourceType(NHS_ACUTE_CDM_PROFILE, sourceType)!;
    const { records, capped } = await collectObjectRecords(deps, caller, sourceType, QUERY_LIMIT);
    return {
      status: 200,
      headers: jsonHeaders(),
      body: { resourceType: mapping.cdmResource, total: records.length, truncated: capped, records },
    };
  } catch (err) {
    logger.error({ err: err instanceof Error ? err.message : 'unknown' }, 'CDM object list error');
    return error(500, 'Internal server error');
  }
}

/**
 * Dataset export for an object-kind source type as NDJSON or CSV. Reuses the
 * same auth / redaction / consent / projection pipeline as the list route, so
 * an export never leaks anything the list route would not.
 */
export async function handleObjectExport(
  deps: ApiDependencies,
  caller: Caller,
  sourceType: string,
  format: ExportFormat,
): Promise<CdmResponse> {
  try {
    const mapping = findMappingBySourceType(NHS_ACUTE_CDM_PROFILE, sourceType)!;
    const { records, capped } = await collectObjectRecords(deps, caller, sourceType, EXPORT_LIMIT, true);
    const filenameBase = `${mapping.cdmResource}-${sourceType}`;

    // The export is capped at EXPORT_LIMIT rows. If the underlying query hit the
    // cap, signal truncation explicitly (header + warning) so a consumer never
    // mistakes a partial extract for a complete one.
    if (capped) {
      logger.warn(
        { sourceType, limit: EXPORT_LIMIT },
        'CDM export truncated at EXPORT_LIMIT — extract is incomplete',
      );
    }
    const truncationHeaders: Record<string, string> = {
      'X-CDM-Export-Truncated': String(capped),
      'X-CDM-Export-Limit': String(EXPORT_LIMIT),
    };

    if (format === 'csv') {
      return {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filenameBase}.csv"`,
          ...truncationHeaders,
        },
        body: toCsv(mapping.fields.map(f => f.cdmField), records),
      };
    }

    // NDJSON: one full CDM record (incl. _provenance) per line.
    return {
      status: 200,
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filenameBase}.ndjson"`,
        ...truncationHeaders,
      },
      body: records.map(r => JSON.stringify(r)).join('\n'),
    };
  } catch (err) {
    logger.error({ err: err instanceof Error ? err.message : 'unknown' }, 'CDM object export error');
    return error(500, 'Internal server error');
  }
}

/**
 * Serialise CDM records to CSV. Columns are the resource's mapped CDM fields
 * plus `resourceType`/`id` and a flattened `_lossyFields` provenance column.
 * Nested values are JSON-encoded; the full structured form is in NDJSON.
 */
function toCsv(cdmFields: string[], records: CdmRecord[]): string {
  const columns = ['resourceType', 'id', ...cdmFields.filter(c => c !== 'id'), '_lossyFields'];
  const escape = (value: unknown): string => {
    if (value === undefined || value === null) return '';
    let str: string;
    if (typeof value === 'object') {
      str = JSON.stringify(value);
    } else {
      str = String(value);
    }
    return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };
  const header = columns.join(',');
  const lines = records.map(rec => {
    const row = rec as unknown as Record<string, unknown>;
    return columns
      .map(col => {
        if (col === '_lossyFields') return escape((rec._provenance?.lossyFields ?? []).join(';'));
        return escape(row[col]);
      })
      .join(',');
  });
  return [header, ...lines].join('\n');
}

export async function handleEncounterSearch(
  deps: ApiDependencies,
  req: CdmRequest,
  caller: Caller,
): Promise<CdmResponse> {
  try {
    const patientParam = req.query['patient'];
    if (!patientParam) {
      return error(400, 'The "patient" query parameter is required for Encounter projection.');
    }
    const patientId = patientParam.replace(/^Patient\//, '');
    if (!patientId) return error(400, 'Invalid patient reference.');

    // One that has ended too: it is mapped to status=finished.
    const mapping = findMappingBySourceType(NHS_ACUTE_CDM_PROFILE, 'AdmittedTo')!;
    const found = await readsFor(deps, caller).allLinks('Patient', patientId, 'AdmittedTo', 'outbound', fieldsOf(mapping));
    if (found.is === 'denied') return error(403, `Access denied to Patient ${patientId}`);

    // Flatten links to object shape for the profile-driven projection
    // (same approach as the FHIR Encounter path).
    const encounterObjects = found.links.map(link => ({
      _id: link._id,
      _version: link._version,
      _updatedAt: link._updatedAt,
      patientId,
      wardId: link._toId,
      admissionDate: link.admissionDate,
      expectedDischarge: link.expectedDischarge,
      reason: link.reason,
      status: link._deletedAt ? 'DISCHARGED' : 'ACTIVE',
    })) as unknown as Record<string, unknown>[];

    const records: CdmRecord[] = encounterObjects.map(r => projectToCdm(r, mapping, NHS_ACUTE_CDM_PROFILE));

    return {
      status: 200,
      headers: jsonHeaders(),
      body: { resourceType: 'Encounter', total: records.length, records },
    };
  } catch (err) {
    logger.error({ err: err instanceof Error ? err.message : 'unknown' }, 'CDM Encounter search error');
    return error(500, 'Internal server error');
  }
}
