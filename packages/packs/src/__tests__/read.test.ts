import { describe, it, expect } from 'vitest';
import { readYaml } from '../read.js';
import type { Problem } from '../problems.js';

const PACK = `format: 1
name: library
version: 0.1.0
namespace: example.library
schema:
  - schema/book.odl
dataSubjects: {}
`;

function read(text: string): { value: unknown; problems: Problem[] } {
  const problems: Problem[] = [];
  return { value: readYaml('pack', 'pack.yaml', text, problems)?.value, problems };
}

describe('pack.yaml', () => {
  it('is read as it stands', () => {
    const { value, problems } = read(PACK);
    expect(problems).toEqual([]);
    expect(value).toEqual({ format: 1, name: 'library', version: '0.1.0', namespace: 'example.library', schema: ['schema/book.odl'], dataSubjects: {} });
  });

  it.each([
    ['a key that is not known', `${PACK}permisions:\n  - a.fga\n`, 8, /"permisions" is not known here/],
    ['a key that is given twice', `${PACK}name: other\n`, 8, /unique/i],
    ['a value of the wrong type', PACK.replace('library\n', '7\n'), 2, /"name" must be text/],
    ['a version that is no version', PACK.replace('0.1.0', 'one'), 3, /"version".*1\.2\.3/],
    ['a file given as something else', PACK.replace('schema/book.odl', '{ file: x }'), 6, /must be text/],
    ['a file outside the pack', PACK.replace('schema/book.odl', '../other/book.odl'), 6, /inside the pack/],
    ['a path with an empty part', PACK.replace('schema/book.odl', 'schema//book.odl'), 6, /inside the pack/],
    ['a file named by its full path', PACK.replace('schema/book.odl', '/etc/book.odl'), 6, /inside the pack/],
    ['a capability that does not exist', `${PACK}capabilities: [fihr]\n`, 8, /fhir, cdm/],
    ['an alias', `${PACK}description: &a x\nactions: [*a]\n`, 9, /alias/i],
    ['a second document', `${PACK}---\nname: x\n`, 8, /one document/i],
    ['text that is not YAML', 'name: [\n', undefined, /./],
  ])('refuses %s, and says where', (_name, text, line, message) => {
    const { value, problems } = read(text);
    expect(value).toBeUndefined();
    expect(problems.map((p) => p.message).join('\n')).toMatch(message);
    if (line !== undefined) expect(problems.map((p) => p.line)).toContain(line);
    expect(problems.every((p) => p.file === 'pack.yaml')).toBe(true);
  });

  it('says of a pack without a format that it is an old one', () => {
    const { problems } = read(PACK.replace('format: 1\n', ''));
    expect(problems).toHaveLength(1);
    expect(problems[0]!.message).toMatch(/"format: 1".*v0\.4/);
  });

  it('says of a later format that this version cannot read it', () => {
    const { problems } = read(PACK.replace('format: 1', 'format: 2'));
    expect(problems).toHaveLength(1);
    expect(problems[0]!.message).toMatch(/format 2/);
  });

  it('reports everything at once', () => {
    const { problems } = read(PACK.replace('0.1.0', 'one') + 'provides: {}\nsead: []\n');
    expect(problems.map((p) => p.line)).toEqual([3, 8, 9]);
  });
});
