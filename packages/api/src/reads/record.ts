/**
 * Who read what. Each read of a type that is audited waits here until its record is stored, and only then
 * gives its answer: a read whose record cannot be stored fails.
 */

import type { ObjectType } from '@openfoundry/odl';
import type { AuditDetail, AuditedObject, AuditedPerson } from '@openfoundry/spi';
import { subjectsOf } from '../access.js';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';

export interface ReadRecord extends Required<Pick<AuditDetail, 'kind'>>, Pick<AuditDetail, 'fields' | 'field' | 'event'> {
  /** The type that was asked for. */
  type: string;
  /** The object that was named, if it is there and the reader has the permission. */
  id?: string;
  /** What the answer has. */
  objects?: AuditedObject[];
  /** Why it was refused. */
  code?: 'FORBIDDEN' | 'CONSENT_DENIED';
}

const QUERIES: ReadonlySet<ReadRecord['kind']> = new Set(['list', 'search', 'aggregate', 'export']);

const audited = new WeakMap<object, Map<string, boolean>>();
/** What the pack says of the type. If it says nothing: whether it is about somebody whose consent counts. */
export function isAudited({ schema, dataSubjects }: Pick<ApiDependencies, 'schema' | 'dataSubjects'>, type: ObjectType): boolean {
  let known = audited.get(schema);
  if (!known) audited.set(schema, known = new Map());
  let is = known.get(type.name);
  if (is === undefined) known.set(type.name, is = type.directives.find((d) => d.kind === 'objectType')?.auditReads ?? subjectsOf(schema, type, dataSubjects).length > 0);
  return is;
}

/** Each person once, as a record can name them in a field and by a link too. None for a type that is about nobody. */
export function everybody(...about: (readonly AuditedPerson[] | undefined)[]): Pick<AuditedObject, 'about'> {
  const people = new Map(about.flatMap((some) => some ?? []).map((person) => [`${person.type}:${person.id}`, person]));
  return people.size > 0 ? { about: [...people.values()] } : {};
}

type Request = Pick<ResolverContext, 'user' | 'requestContext'>;
const recorders = new WeakMap<Request, (read: ReadRecord) => Promise<void>>();

/**
 * For one request. What is to be recorded while another record of it is being written waits, and is written together:
 * a query can follow a field from each of a thousand objects. Done when the record is stored.
 */
export function recorderFor(deps: ApiDependencies, request: Request): (read: ReadRecord) => Promise<void> {
  let record = recorders.get(request);
  if (record) return record;
  const { user, requestContext: { tenantId, traceId } } = request;
  const write = (reads: readonly ReadRecord[]): Promise<void> => deps.auditWriter.writeAll(joined(reads).map(({ type, id, objects, code, ...detail }) => ({
    tenantId,
    actor: { type: 'user', id: user.id, roles: user.roles },
    operation: { type: QUERIES.has(detail.kind) ? 'query' : 'read', objectType: type, ...(id !== undefined && { objectId: id }) },
    ...(objects && { objects }),
    ...(code && { code }),
    detail: { result: code ? 'denied' : 'success', ...detail },
    traceId,
  })));
  let waiting: ReadRecord[] = [];
  /** The write that takes what is waiting. Its failure is that of everybody who waits for it, and of nobody else. */
  let next: Promise<void> | undefined;
  let last: Promise<unknown> = Promise.resolve();
  recorders.set(request, record = (read) => {
    waiting.push(read);
    if (!next) {
      const mine = next = last.then(() => {
        const reads = waiting;
        [waiting, next] = [[], undefined];
        return write(reads);
      });
      last = mine.catch(() => undefined);
    }
    return next;
  });
  return record;
}

/** One field that was followed from many objects is one record. Nothing else is joined: each can have an outcome of its own. */
function joined(reads: readonly ReadRecord[]): ReadRecord[] {
  const fields = new Map<string, ReadRecord>();
  return reads.flatMap((read) => {
    if (read.kind !== 'field') return [read];
    const key = JSON.stringify([read.type, read.field, read.fields]);
    const same = fields.get(key);
    if (same) {
      same.objects!.push(...read.objects!);
      return [];
    }
    const first = { ...read, objects: [...read.objects!] };
    fields.set(key, first);
    return [first];
  });
}
