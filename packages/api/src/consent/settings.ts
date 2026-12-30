/**
 * Up to v0.4 the deployment said whose consent counts, and for what. Now the packs do. A
 * setting that is still there must agree with them: if it was passed over, a check that
 * somebody relies on could go without a word.
 */
import type { CompiledPacks } from '@openfoundry/packs';

type Env = Readonly<Record<string, string | undefined>>;

const listOf = (text: string): string[] => text.split(',').map((v) => v.trim()).filter(Boolean);

const same = (a: readonly string[], b: readonly string[]): boolean => (
  a.every((x) => b.includes(x)) && b.every((x) => a.includes(x))
);

/** Throws if one of the old settings says something else than the packs. Each is read as v0.4 read it. */
export function checkConsentSettings(env: Env, { dataSubjects, consentPurposes }: Pick<CompiledPacks, 'dataSubjects' | 'consentPurposes'>): void {
  const subjects = [...dataSubjects];
  const purposesOf = (people: typeof subjects): string[] => [...new Set(people.map(([, { purpose }]) => purpose))];
  const said: [setting: string, values: readonly string[], packs: readonly string[], where: string][] = [
    ['CONSENT_SUBJECT_TYPES', listOf(env['CONSENT_SUBJECT_TYPES'] ?? ''), subjects.map(([type]) => type), 'the types under "dataSubjects"'],
    ['CONSENT_PURPOSES', listOf(env['CONSENT_PURPOSES'] ?? ''), consentPurposes, 'the purposes of "dataSubjects" and "consentPurposes"'],
    ['DEFAULT_CONSENT_PURPOSE', [env['DEFAULT_CONSENT_PURPOSE']?.trim() ?? ''].filter(Boolean), purposesOf(subjects), '"purpose" of each of the "dataSubjects"'],
    // Not trimmed: with spaces around it, it matched no purpose, and the exemption was never used.
    ['CONSENT_EXEMPTION_PURPOSE', [env['CONSENT_EXEMPTION_PURPOSE'] ?? ''].filter(Boolean), purposesOf(subjects.filter(([, { exemption }]) => exemption !== undefined)), '"purpose" of the "dataSubjects" with an "exemption"'],
  ];
  const wrong = said.flatMap(([setting, values, packs, where]) => (
    values.length === 0 || same(values, packs) ? [] : [`  ${setting} is "${values.join(',')}", and the packs say "${packs.join(',')}" (${where}).`]
  ));
  if (wrong.length === 0) return;
  throw new Error(
    `Whose consent counts, and for what, is now said in the pack.yaml of each pack, and these settings disagree with it:\n${wrong.join('\n')}\n`
    + 'If the packs are right, remove the settings. If not, correct pack.yaml: without that, consent would not be asked as before.',
  );
}
