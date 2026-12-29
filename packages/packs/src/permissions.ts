/**
 * Reads files of permission rules, and writes them out in one form.
 *
 * What is passed on is what was read here, not the text of the file, so that nothing
 * can mean one thing to these checks and another to the gateway. `parseAccessRules`
 * says whether the rules themselves are right.
 */

import type { Problem } from './problems.js';

export interface RuleType {
  name: string;
  line: number;
  relations: { name: string; expression: string; line: number }[];
}

export const HEADER = ['model', '  schema 1.1', '', 'type user'];

export function readPermissionRules(file: string, text: string, problems: Problem[]): RuleType[] {
  const types: RuleType[] = [];
  let current: RuleType | 'user' | undefined;
  let hasUser = false;
  let saidOfUser = false;
  text.split(/\r?\n/).forEach((source, i) => {
    const line = i + 1;
    const say = (message: string): void => { problems.push({ file, line, message }); };
    const words = source.replace(/(^|\s)#.*$/, '').trim().replace(/\s+/g, ' ').replace(/\[ ?([^\]]*?) ?\]/g, '[$1]');
    if (words === '' || (!current && (words === 'model' || words === 'schema 1.1'))) return;

    if (words === 'type user') {
      if (hasUser) say('type "user" is declared twice.');
      hasUser = true;
      current = 'user';
      return;
    }
    const type = /^type (\S+)$/.exec(words)?.[1];
    if (type !== undefined) {
      current = { name: type, line, relations: [] };
      types.push(current);
      return;
    }
    const [, name, expression] = /^define ([^:\s]+) ?: ?(.+)$/.exec(words) ?? [];
    if (words !== 'relations' && (name === undefined || expression === undefined)) say(`Cannot read "${words}".`);
    else if (!current) say(`"${words}" belongs to no type.`);
    else if (current === 'user') {
      if (!saidOfUser) say('The type "user" cannot have relations.');
      saidOfUser = true;
    } else if (name !== undefined && expression !== undefined) current.relations.push({ name, expression, line });
  });
  return types;
}

/** Each line of a type, and the line of the file that it comes from. */
export function writeRuleType({ name, line, relations }: RuleType): { text: string; line: number }[] {
  return [
    { text: '', line },
    { text: `type ${name}`, line },
    ...(relations.length > 0 ? [{ text: '  relations', line }] : []),
    ...relations.map((r) => ({ text: `    define ${r.name}: ${r.expression}`, line: r.line })),
  ];
}
