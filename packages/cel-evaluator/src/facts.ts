/**
 * Writes the values that a rule is asked about, as the Go side reads them.
 */

/**
 * What is known about a value beforehand. Only whole numbers need it: JavaScript has
 * one kind of number, and CEL two that behave differently. Everything that is not
 * declared `Int` is a floating point number, as it is in the JSON of CEL itself.
 * Shapes may refer to each other in a circle, as object types do.
 */
export type Shape = 'Int' | 'Any' | { list: Shape } | { fields: Readonly<Record<string, Shape>> };

/** More levels than any object needs; without a limit a circle would never end. */
const MAX_DEPTH = 100;

export class FactsError extends Error {
  override name = 'FactsError';
}

export function writeFacts(
  values: Readonly<Record<string, unknown>>,
  shapes: Readonly<Record<string, Shape>>,
  unknown: readonly (readonly string[])[],
): Uint8Array {
  const variables = Object.keys(shapes).map((name) => {
    if (!Object.hasOwn(values, name)) throw new FactsError(`there is no value for ${name}`);
    return `${text(name, name)}:${write(values[name], shapes[name]!, name, 0)}`;
  });
  return new TextEncoder().encode(`{"values":{${variables.join()}},"unknown":${JSON.stringify(unknown)}}`);
}

function write(value: unknown, shape: Shape, path: string, depth: number): string {
  if (depth > MAX_DEPTH) throw new FactsError(`${path} has too many levels`);
  switch (typeof value) {
    case 'undefined':
      return 'null';
    case 'boolean':
      return String(value);
    case 'string':
      return text(value, path);
    case 'bigint':
      if (shape !== 'Int') throw new FactsError(`${path} is not declared as a whole number`);
      if (BigInt.asIntN(64, value) !== value) throw new FactsError(`${path} is outside 64 bits`);
      return String(value);
    case 'number':
      return shape === 'Int' ? whole(value, path) : floating(value, path);
    case 'object':
      break;
    default:
      throw new FactsError(`${path} is a ${typeof value}`);
  }
  if (value === null) return 'null';
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new FactsError(`${path} is not a date`);
    return `"${value.toISOString()}"`;
  }
  if (Array.isArray(value)) {
    const element = typeof shape === 'object' && 'list' in shape ? shape.list : 'Any';
    // Array.from, since `map` skips the holes of a list.
    return `[${Array.from(value, (v, i) => write(v, element, `${path}[${i}]`, depth + 1)).join()}]`;
  }
  const fields = typeof shape === 'object' && 'fields' in shape ? shape.fields : {};
  const entries = Object.entries(value).filter(([, v]) => v !== undefined).map(([name, v]) => (
    `${text(name, path)}:${write(v, Object.hasOwn(fields, name) ? fields[name]! : 'Any', `${path}.${name}`, depth + 1)}`
  ));
  return `{${entries.join()}}`;
}

function text(value: string, path: string): string {
  // Half of a pair would become another character on the way.
  if (!value.isWellFormed()) throw new FactsError(`${path} holds text that is not valid Unicode`);
  return JSON.stringify(value);
}

function whole(value: number, path: string): string {
  if (!Number.isInteger(value)) throw new FactsError(`${path} is not a whole number`);
  // From 2^53 on, another number may have been meant.
  if (!Number.isSafeInteger(value)) throw new FactsError(`${path} is too large to be exact`);
  return String(value + 0);
}

function floating(value: number, path: string): string {
  if (!Number.isFinite(value)) throw new FactsError(`${path} is not a finite number`);
  const written = Object.is(value, -0) ? '-0' : String(value);
  return /[.e]/.test(written) ? written : `${written}.0`;
}
