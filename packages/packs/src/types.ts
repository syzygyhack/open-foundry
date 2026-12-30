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
  /** The name by which the links of the seeds refer to it. */
  ref?: string;
  fields: Record<string, unknown>;
}

export interface SeedLink {
  type: string;
  /** A `ref`, or the ID of an object. */
  from: string;
  to: string;
  fields?: Record<string, unknown>;
}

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
  /** Constraints, preconditions and conditions. All of them compile. */
  rules: Rule[];
  /** The permission rules of each file, written out in one form. */
  permissionRules: string[];
  fieldPermissions: FieldPermissions[];
  seeds: SeedManifest[];
  connectors: ConnectorManifest[];
}
