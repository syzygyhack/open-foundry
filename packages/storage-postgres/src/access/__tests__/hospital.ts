/** A small hospital for the tests of tenants, deletions, consent and the access lock. */
import { parseAccessRules } from '@openfoundry/odl';
import type { AccessSql, AccessSqlOptions } from '../index.js';
import { createAccessSql } from '../index.js';
import type { Facts } from './fixture.js';
import { readSchema } from './fixture.js';

export const schema = readSchema(`
  type Ward @objectType { id: ID! @primary name: String }
  type Patient @objectType { id: ID! @primary name: String }
  type Bed @objectType { id: ID! @primary ward: Ward }
  type Pump @objectType { id: ID! @primary name: String }
  type Transfer @objectType { id: ID! @primary patient: Patient }
  type Referral @objectType { id: ID! @primary patient: Patient }
  type Report @objectType { id: ID! @primary name: String }
  type Notice @objectType { id: ID! @primary name: String }
  type Letter @objectType { id: ID! @primary name: String }
  type Customer @objectType { id: ID! @primary name: String }
  type Account @objectType { id: ID! @primary patient: Patient customer: Customer }
  type AdmittedTo @linkType(from: "Patient", to: "Ward", cardinality: MANY_TO_MANY) { id: ID! @primary }
  type PumpAtBed @linkType(from: "Pump", to: "Bed", cardinality: MANY_TO_ONE) { id: ID! @primary }
  type ReportAbout @linkType(from: "Report", to: "Patient", cardinality: MANY_TO_MANY) { id: ID! @primary }
  type LetterTo @linkType(from: "Letter", to: "Patient", cardinality: MANY_TO_ONE) { id: ID! @primary }
  type CustomerOf @linkType(from: "Customer", to: "Patient", cardinality: MANY_TO_MANY) { id: ID! @primary }
  type TransferOf @linkType(from: "Transfer", to: "Patient", cardinality: MANY_TO_MANY) { id: ID! @primary }
  type NamedIn @linkType(from: "Patient", to: "Notice", cardinality: MANY_TO_MANY) { id: ID! @primary }`);

export const rules = parseAccessRules(`
  type user
  type ward
    relations
      define assigned: [user]
      define viewer: assigned
  type patient
    relations
      define admitted_to: [ward]
      define clinician: [user]
      define carer: [user]
      define viewer: clinician or viewer from admitted_to
  type bed
    relations
      define in_ward: [ward]
      define viewer: viewer from in_ward
  type pump
    relations
      define at_bed: [bed]
      define viewer: viewer from at_bed
  type transfer
    relations
      define viewer: [user]
  type referral
    relations
      define viewer: [user]
  type report
    relations
      define about: [patient]
      define viewer: [user]
      define reader: viewer from about
  type notice
    relations
      define viewer: [user]
  type letter
    relations
      define viewer: [user]
  type customer
    relations
      define carer: [user]
      define viewer: [user]
  type account
    relations
      define viewer: [user]`);

export const sources: AccessSqlOptions['sources'] = {
  'patient.admitted_to': { kind: 'link', link: 'AdmittedTo', objectIs: 'from' },
  'bed.in_ward': { kind: 'reference', field: 'ward' },
  'report.about': { kind: 'link', link: 'ReportAbout', objectIs: 'from' },
  'pump.at_bed': { kind: 'link', link: 'PumpAtBed', objectIs: 'from' },
};

export const CARE = 'DIRECT_CARE';
export const KYC = 'KYC';

export const consent: NonNullable<AccessSqlOptions['consent']> = {
  subjects: {
    ward: [], bed: [], pump: [],
    patient: [{ kind: 'self' }],
    transfer: [{ kind: 'reference', field: 'patient', required: true }],
    referral: [{ kind: 'reference', field: 'patient', required: false }],
    report: [{ kind: 'link', link: 'ReportAbout', objectIs: 'from', required: true }],
    notice: [{ kind: 'link', link: 'NamedIn', objectIs: 'to', required: false }],
    customer: [{ kind: 'self' }],
    account: [{ kind: 'reference', field: 'patient', required: false }, { kind: 'reference', field: 'customer', required: true }],
    // No permission comes from this link.
    letter: [{ kind: 'link', link: 'LetterTo', objectIs: 'from', required: true }],
  },
  purposes: { patient: CARE, customer: KYC },
  // Not the permission that is checked: a carer need not be a viewer. For customers there is none.
  exemptions: { patient: 'carer' },
};

export const accessSql = (facts: Facts, options: Partial<AccessSqlOptions> = {}): AccessSql =>
  createAccessSql({ rules, schema, sources, consent, dataSchema: facts.name, accessSchema: facts.accessName, ...options });
