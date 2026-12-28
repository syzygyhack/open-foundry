/**
 * Tables and facts for the permission tests, and a client for a real OpenFGA.
 * The tables come from our own schema code.
 */
import { parseOdl } from '@openfoundry/odl';
import type { ParsedSchema } from '@openfoundry/odl';
import pg from 'pg';
import { generateLinkTableDDL } from '../../schema/ddl-links.js';
import { generateObjectTableDDL } from '../../schema/ddl-objects.js';
import { pgIdent, snakeCase } from '../../schema/type-mapping.js';
import { generateAccessDDL } from '../index.js';

export function readSchema(source: string): ParsedSchema {
  return parseOdl(source);
}

let schemas = 0;

/** One schema of tables, dropped by `close`. */
export class Facts {
  readonly name = `access_${process.pid}_${++schemas}`;
  /** Apart from the data, as in a deployment. */
  readonly accessName = `${this.name}_grants`;
  private links = 0;
  private constructor(readonly db: pg.Pool | pg.Client, private readonly schema: ParsedSchema) {}

  static async create(db: pg.Pool | pg.Client, schema: ParsedSchema): Promise<Facts> {
    const facts = new Facts(db, schema);
    const statements = [`CREATE SCHEMA "${facts.name}"`];
    for (const type of schema.objectTypes) {
      const properties = type.fields
        .filter((f) => !f.directives.some((d) => ['primary', 'computed', 'link'].includes(d.kind)))
        .map((f) => ({ name: f.name, type: f.type.name }));
      // Without the history tables, which nothing here reads.
      statements.push(...generateObjectTableDDL({ name: type.name, properties }, facts.name).filter((sql) => !sql.includes('_history')));
    }
    for (const { name, from, to, cardinality } of schema.linkTypes) {
      statements.push(...generateLinkTableDDL({ name, fromType: from, toType: to, cardinality }, facts.name));
    }
    statements.push(...generateAccessDDL(facts.accessName));
    await db.query(statements.join(';\n').replaceAll(';;', ';'));
    return facts;
  }

  close(): Promise<unknown> {
    return this.db.query(`DROP SCHEMA "${this.name}", "${this.accessName}" CASCADE`);
  }

  /**
   * Empty every table. A schema for each test left PostgreSQL thousands of files to
   * write out, for which the next test that dropped a database had to wait.
   */
  async clear(): Promise<void> {
    const { rows } = await (this.db as pg.Pool).query<{ name: string }>(
      `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname IN ($1, $2)`, [this.name, this.accessName],
    );
    await this.db.query(rows.map(({ name }) => `DELETE FROM ${name}`).join('; '));
  }

  table(type: string): string {
    return `"${this.name}".${pgIdent(snakeCase(type))}`;
  }

  async object(type: string, id: string, { tenant = 't1', deleted = false, storedAs = type, ...fields }: Record<string, unknown> = {}): Promise<void> {
    const names = Object.keys(fields);
    await this.db.query(
      `INSERT INTO ${this.table(type)} ("_tenant_id", "_id", "_type", "_deleted_at"${names.map((n) => `, ${pgIdent(snakeCase(n))}`).join('')})
       VALUES ($1, $2, $3, $4${names.map((_, i) => `, $${i + 5}`).join('')})`,
      [tenant, id, storedAs, deleted ? new Date() : null, ...Object.values(fields)],
    );
  }

  async link(name: string, from: string, to: string, options: { tenant?: string; deleted?: boolean; fromType?: string; toType?: string; storedAs?: string } = {}): Promise<void> {
    const type = this.schema.linkTypes.find((l) => l.name === name)!;
    await this.db.query(
      `INSERT INTO ${this.table(name)} ("_tenant_id", "_id", "_type", "_from_type", "_from_id", "_to_type", "_to_id", "_deleted_at")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [options.tenant ?? 't1', `l${++this.links}`, options.storedAs ?? name, options.fromType ?? type.from, from, options.toType ?? type.to, to, options.deleted ? new Date() : null],
    );
  }

  async decide(type: string, id: string, purpose: string, decision: string, tenant = 't1'): Promise<void> {
    await this.db.query(
      `INSERT INTO "${this.accessName}"."consent" ("tenant_id", "subject_type", "subject_id", "purpose", "decision") VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT ("tenant_id", "subject_type", "subject_id", "purpose") DO UPDATE SET "decision" = excluded."decision"`,
      [tenant, type, id, purpose, decision],
    );
  }

  async optOut(type: string, id: string, tenant = 't1'): Promise<void> {
    await this.db.query(`INSERT INTO "${this.accessName}"."opt_outs" ("tenant_id", "subject_type", "subject_id") VALUES ($1, $2, $3)`, [tenant, type, id]);
  }

  async grant(type: string, id: string, relation: string, user: string, tenant = 't1'): Promise<void> {
    await this.db.query(
      `INSERT INTO "${this.accessName}"."grants" ("tenant_id", "object_type", "object_id", "relation", "user_id") VALUES ($1, $2, $3, $4, $5)`,
      [tenant, type, id, relation, user],
    );
  }
}

// ─── OpenFGA ───

export interface Tuple { user: string; relation: string; object: string }

/** One store in a real OpenFGA server, with its own model and tuples. */
export class OpenFga {
  private constructor(private readonly url: string, private readonly store: string, private readonly model: string) {}

  static async create(url: string, typeDefinitions: unknown[], tuples: Tuple[]): Promise<OpenFga> {
    const { id } = await post<{ id: string }>(`${url}/stores`, { name: 'access-test' });
    const { authorization_model_id: model } = await post<{ authorization_model_id: string }>(
      `${url}/stores/${id}/authorization-models`, { schema_version: '1.1', type_definitions: typeDefinitions },
    );
    for (let i = 0; i < tuples.length; i += 100) {
      await post(`${url}/stores/${id}/write`, { authorization_model_id: model, writes: { tuple_keys: tuples.slice(i, i + 100) } });
    }
    return new OpenFga(url, id, model);
  }

  async check(questions: Tuple[]): Promise<boolean[]> {
    const answers: boolean[] = [];
    for (let i = 0; i < questions.length; i += 50) {
      const batch = questions.slice(i, i + 50);
      const { result } = await post<{ result: Record<string, { allowed?: boolean; error?: unknown }> }>(`${this.url}/stores/${this.store}/batch-check`, {
        authorization_model_id: this.model,
        checks: batch.map((tuple_key, n) => ({ tuple_key, correlation_id: String(n) })),
      });
      for (const n of batch.keys()) {
        const answer = result[String(n)];
        if (!answer || answer.error) throw new Error(`OpenFGA did not answer: ${JSON.stringify(answer)}`);
        answers.push(answer.allowed ?? false);
      }
    }
    return answers;
  }

  async list(user: string, relation: string, type: string): Promise<string[]> {
    const { objects } = await post<{ objects: string[] }>(`${this.url}/stores/${this.store}/list-objects`, {
      authorization_model_id: this.model, user, relation, type,
    });
    return objects.map((object) => object.slice(type.length + 1)).sort();
  }

  close(): Promise<unknown> {
    return fetch(`${this.url}/stores/${this.store}`, { method: 'DELETE' });
  }
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`);
  return response.json() as Promise<T>;
}
