/**
 * What an action does, as its manifest says. The files are read and checked by
 * `@openfoundry/packs`; see schemas/action.schema.json there.
 */

/**
 * A text is a path, such as `patient.id` or `params.reason`, or a text of its own in
 * quotes: `'CLOSED'`. Everything else stands for itself.
 */
export type Value = string | number | boolean | null;

export interface UpdateObjectEffect {
  type: 'updateObject';
  target: string;
  /** What the caller needs on a target that a path leads to, or `none`. Consent is asked for all the same. */
  permission?: string;
  set: Record<string, Value>;
  condition?: string;
  /** The restricted fields that this gives to people who may not see them, as paths. It shows them to whoever installs the pack. */
  discloses?: string[];
}

export interface CreateLinkEffect {
  type: 'createLink';
  linkType: string;
  from: string;
  to: string;
  properties?: Record<string, Value>;
  condition?: string;
  discloses?: string[];
}

export interface DeleteLinkEffect {
  type: 'deleteLink';
  linkType: string;
  /** At least one of them. */
  filter: { from?: string; to?: string };
  /** If `filter` names one end: what the caller needs on the objects at the other, or `none`. Consent is asked for all the same. */
  permission?: string;
  /** ONE, unless it says otherwise: any other number of links fails the action. */
  expect?: 'ONE' | 'ALL';
  condition?: string;
}

export interface CreateObjectEffect {
  type: 'createObject';
  objectType: string;
  properties: Record<string, Value>;
  discloses?: string[];
}

/** What a person said, or somebody for them. An answer that may be yes or no takes one effect for each. */
export interface RecordConsentEffect {
  type: 'recordConsent';
  subject: string;
  purpose: string;
  decision: 'GRANT' | 'DENY';
  evidence?: Value;
  condition?: string;
  discloses?: string[];
}

export type ActionEffect = UpdateObjectEffect | CreateLinkEffect | DeleteLinkEffect | CreateObjectEffect | RecordConsentEffect;

/** A rule that has to hold, and what the caller is told if it does not. */
export interface Precondition {
  expr: string;
  error: string;
}

/** What is told to others once the effects are stored. `object` is what it is about. */
export type SideEffect = { discloses?: string[] } & (
  | { type: 'event'; name: string; object: string; config: { type: string; data?: Record<string, Value> } }
  | { type: 'webhook'; name: string; object: string; config: { url: string; headers?: Record<string, string>; body: Record<string, Value> } }
);

export interface ActionManifest {
  /** The name of the action type. */
  action: string;
  preconditions: Precondition[];
  /** Applied in order, all or none. */
  effects: ActionEffect[];
  sideEffects: SideEffect[];
  /** Whose it is, for the audit. The compiler of the packs says so, not the file. */
  pack?: { name: string; version: string };
}
