/**
 * What a pack can say already, but what the gateway does not act on yet. It is checked and
 * kept, so that packs need not change again. A release cannot be made while there is
 * anything here: release.yml looks.
 */
export const WAITING: Readonly<Record<string, string>> = {
  '@computed': 'the field is always null',
  '@indexed, beside @searchable': 'only one of the two indexes is made',
  '@objectType(auditReads)': 'reads are not audited',
  'action: webhook.object': 'the receiver is not told which object the webhook is about',
  'pack: dataSubject.emergencyAccess': 'there is no emergency access',
};
