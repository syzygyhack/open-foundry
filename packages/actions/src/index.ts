/**
 * @openfoundry/actions - Action Engine
 *
 * Action manifests and their execution for the Open Foundry platform.
 */

export type {
  ActionManifest, ActionEffect, UpdateObjectEffect, CreateLinkEffect, DeleteLinkEffect, CreateObjectEffect, RecordConsentEffect,
  Precondition, SideEffect, Value,
} from './manifest.js';

export { ActionExecutor, createdName, linkTuples, namesOfAction, packRules } from './executor/index.js';

export type {
  ActionActor,
  ActionContext,
  ActionResult,
  ActionError,
  AffectedObject,
  ChangeType,
  ActionExecutorConfig,
  SecurityLayer,
  PermissionResult,
  SideEffectHandler,
  SideEffectResult,
  SideEffectSubject,
  AuditWriter,
  ActionEventPublisher,
  RelationshipWriter,
  LinkTupleMap,
} from './executor/index.js';

export { SideEffectExecutor, WEBHOOK_SETTING } from './sideeffects/index.js';

export type {
  CloudEvent,
  EventBus,
  HttpClient,
  HttpResponse,
  HttpRequestOptions,
  SideEffectExecutorConfig,
} from './sideeffects/index.js';

export { ToolRegistry } from './tools/index.js';
export type { ToolRegistryConfig } from './tools/index.js';

export type {
  ToolDescriptor,
  ToolKind,
  ToolFilter,
  JsonSchema,
  AgentContext,
  AgentExecutionResult,
  PolicyGuard,
  PolicyGuardResult,
  RiskLevel,
} from './tools/index.js';
