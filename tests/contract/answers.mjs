/**
 * What an author would settle after `odl migrate` in the shipped packs of v0.4.5, each time
 * so that as much as possible stays as it was. check.mjs compares the result with the
 * packs of today. By pack and file: [what is there, what is written instead].
 */
const about = (event, object) => [`  - name: ${event}\n    type: event\n`, `  - name: ${event}\n    type: event\n    object: ${object}\n`];
const hook = (name, object) => [`  - name: ${name}\n    type: webhook\n`, `  - name: ${name}\n    type: webhook\n    object: ${object}\n`];
const NOBODY = ['\nschema:\n', '\ndataSubjects: {}\nschema:\n'];

/** A file as its author leaves it: with the answers, and pack.yaml without the list. */
export function settle(pack, file, text) {
  let result = file === 'pack.yaml' ? text.replace(/# [^\n]*\nunsettled:\n[^]*$/, '') : text;
  for (const [from, to] of ANSWERS[pack]?.[file] ?? []) {
    if (result.split(from).length !== 2) throw new Error(`${pack}/${file} does not have this once: ${from}`);
    result = result.replace(from, () => to);
  }
  return result;
}

export const ANSWERS = {
  core: {},
  'nhs-acute': {
    'pack.yaml': [['\nschema:\n', '\ndataSubjects:\n  Patient: { purpose: DIRECT_CARE, exemption: viewer }\nschema:\n']],
    'schema/links.odl': [
      ['(from: "Patient", to: "Ward", cardinality: MANY_TO_ONE)', '(from: "Patient", to: "Ward", cardinality: MANY_TO_ONE, aboutSubject: NONE)'],
      ['(from: "Patient", to: "Bed", cardinality: ONE_TO_ONE)', '(from: "Patient", to: "Bed", cardinality: ONE_TO_ONE, aboutSubject: NONE)'],
      ['(from: "Patient", to: "Consultant", cardinality: MANY_TO_ONE)', '(from: "Patient", to: "Consultant", cardinality: MANY_TO_ONE, aboutSubject: NONE)'],
      ['(from: "DischargeRecord", to: "Patient", cardinality: MANY_TO_ONE)', '(from: "DischargeRecord", to: "Patient", cardinality: MANY_TO_ONE, aboutSubject: NONE)'],
    ],
    // It read these, which were never declared, so that nobody could give them.
    'schema/actions.odl': [['  dateOfBirth: Date! @param\n', '  family: String @param\n  given: String @param\n  dateOfBirth: Date! @param\n']],
    'actions/admit-patient.yaml': [about('emitAdmissionEvent', 'patient')],
    'actions/discharge-patient.yaml': [about('emitDischargeEvent', 'patient')],
    'actions/transfer-ward.yaml': [about('emitTransferEvent', 'patient')],
  },
  aml: {
    'pack.yaml': [NOBODY],
    // Whoever saw the object saw these.
    'schema/customer.odl': [['name: String! @sensitive', 'name: String!'], ['dateOfBirth: Date @sensitive', 'dateOfBirth: Date'], ['taxId: String @sensitive', 'taxId: String']],
    'schema/account.odl': [['@immutable @sensitive', '@immutable']],
    'permissions/aml-roles.fga': [['    define owner: [customer]\n', ''], ['    define source_account: [account]\n', '']],
    'actions/flag-transaction.yaml': [about('emitTransactionFlaggedEvent', 'transaction')],
    'actions/assign-alert-to-case.yaml': [about('emitAlertAssignedEvent', 'alert')],
    'actions/file-report.yaml': [about('emitSarDraftedEvent', 'investigationCase')],
    'actions/submit-report.yaml': [about('emitSarSubmittedEvent', 'sar'), hook('notifyRegulatorySystem', 'sar')],
  },
  'supply-chain': {
    'pack.yaml': [NOBODY],
    'schema/supplier.odl': [['contactEmail: String @sensitive', 'contactEmail: String']],
    'schema/purchase-order.odl': [['supplier: Supplier!', 'supplier: Supplier! @relation(name: "ordered_from")']],
    'schema/shipment.odl': [['destination: Facility!', 'destination: Facility! @relation(name: "ships_to")']],
    'schema/inventory-record.odl': [['facility: Facility!', 'facility: Facility! @relation(name: "at_facility")']],
    'actions/create-order.yaml': [about('emitOrderCreatedEvent', 'purchaseOrder')],
    'actions/ship-order.yaml': [about('emitShipmentCreatedEvent', 'order')],
    'actions/receive-shipment.yaml': [about('emitShipmentReceivedEvent', 'shipment'), hook('notifyStockLevelChange', 'shipment')],
  },
};
