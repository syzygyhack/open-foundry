import type { ActionManifest } from '@openfoundry/actions';
import type { Rule } from '@openfoundry/engine';
import type { ParsedSchema } from '@openfoundry/odl';

/** The content of pack.yaml; see schemas/pack.schema.json. */
export interface PackYaml {
  name: string;
  version: string;
  namespace: string;
  description?: string;
  dependencies?: Record<string, string>;
  capabilities?: string[];
  /** Required with `schema`. */
  dataSubjects?: Record<string, DataSubject>;
  consentPurposes?: string[];
  schema?: string[];
  actions?: string[];
  permissions?: string[];
  fieldPermissions?: string[];
  seeds?: string[];
  connectors?: string[];
}

export interface CompiledPack extends PackYaml {
  dir: string;
  /** How many types of each kind it defines. */
  types: { objectTypes: number; linkTypes: number; actionTypes: number; enums: number };
  sends: Sent[];
}

/** An event or webhook of an action, or an effect that copies a restricted field to where others see it. */
export interface Sent {
  action: string;
  by: string;
  paths: string[];
  restricted: string[];
}

/** A type of person whose consent counts. */
export interface DataSubject {
  /** What reads of such a person, and actions on one, are for. */
  purpose: string;
  /** Who has this permission on the person needs no recorded decision, if the deployment allows it. */
  exemption?: string;
  /** Who has it may see a person who refused, in an emergency. */
  emergencyAccess?: string;
}

/** What leads from an object to the one that it has a relation to. */
export type RelationSource =
  /** A link type. `objectIs`: the end at which the object with the relation is. */
  | { kind: 'link'; link: string; objectIs: 'from' | 'to' }
  /** A field that holds the ID of the other object. */
  | { kind: 'reference'; field: string };

/** What the caller of an action needs. All of it. */
export interface ActionAccess {
  /** One of these, as the login gives them. */
  roles?: string[];
  /** The permission on each object that is given. If it is a list, on every one of them. */
  objects: {
    param: string;
    /** As the permission rules name it. */
    type: string;
    permission: string;
    /** Whether it has to be given; a list then has at least one. */
    required: boolean;
  }[];
}

/** Who sees which fields of an object or link type. A field that is not named here is hidden. */
export interface FieldPermissions {
  objectType: string;
  /** The ID among them. */
  alwaysVisible: string[];
  /** By the roles that the login of a user gives. */
  fieldsByRole: Record<string, string[]>;
}

export interface SeedObject {
  type: string;
  /** What other seeds call it. In compiled packs with the name of the pack in front: `library:dune`. */
  ref: string;
  fields: Record<string, unknown>;
}

export interface SeedLink {
  type: string;
  /** The `ref` of an object, as that has it. */
  from: string;
  to: string;
  fields?: Record<string, unknown>;
}

/** One file. A field that refers to an object holds its `ref`. */
export interface SeedManifest {
  packName: string;
  objects: SeedObject[];
  links: SeedLink[];
}

export interface ConnectorManifest {
  packName: string;
  connector: string;
  config: Record<string, unknown>;
}

/** What a set of packs says, checked and as one. Nothing else reads the files of a pack. */
export interface CompiledPacks {
  packs: CompiledPack[];
  schema: ParsedSchema;
  /** By the name of the action. There is one for every action type. */
  manifests: ReadonlyMap<string, ActionManifest>;
  /** Who may run each action, by its name. There is one for every action type. */
  access: ReadonlyMap<string, ActionAccess>;
  /** The people whose consent counts, by the name of their type. */
  dataSubjects: ReadonlyMap<string, DataSubject>;
  /** What consent can be recorded for. */
  consentPurposes: readonly string[];
  /** What stands behind each relation from object to object, as `patient.admitted_to`. */
  relations: Readonly<Record<string, RelationSource>>;
  /** Constraints, preconditions and conditions. All of them compile. */
  rules: Rule[];
  /** The permission rules of all packs, written out in one form. */
  permissionRules: string;
  fieldPermissions: FieldPermissions[];
  seeds: SeedManifest[];
  connectors: ConnectorManifest[];
}
