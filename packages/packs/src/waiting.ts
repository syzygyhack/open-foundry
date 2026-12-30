/**
 * What a pack can say already, but what the gateway does not act on yet. It is checked and
 * kept, so that packs need not change again. A release cannot be made while there is
 * anything here: release.yml looks.
 */
export const WAITING: Readonly<Record<string, string>> = {
  '@computed': 'the field is always null',
  '@computed(operational)': 'the field is always null',
  '@indexed, beside @searchable': 'only one of the two indexes is made',
  '@link(showWithheld)': 'what is withheld is left out of the list',
  '@linkType(aboutSubject)': 'only a field that refers to a person makes a record one about them',
  '@objectType(auditReads)': 'reads are not audited',
  '@objectType(plural)': 'the API makes its plurals itself',
  '@param(despiteRefusal)': 'a refusal stops the action',
  '@relation, on a field that holds an ID': 'it gives no access',
  'action: webhook.object': 'the receiver is not told which object the webhook is about',
  'pack: dataSubject.emergencyAccess': 'there is no emergency access',
  'seeds: an object without a unique value, name or title': 'it is made again at every start',
};
