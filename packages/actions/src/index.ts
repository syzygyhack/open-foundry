/**
 * @openfoundry/actions - Action Engine
 *
 * Action manifests and their execution for the Open Foundry platform.
 */

export { parseActionManifest } from './parser/index.js';

export type {
  ActionManifest,
  ActionEffect,
  UpdateObjectEffect,
  CreateLinkEffect,
  DeleteLinkEffect,
  CreateObjectEffect,
  Precondition,
  SideEffect,
  RollbackConfig,
  RollbackPolicy,
  UndoConfig,
  UndoOverride,
  ManifestIssue,
  ManifestIssueSeverity,
  ManifestValidationResult,
} from './parser/index.js';

export { ActionExecutor, packRules } from './executor/index.js';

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
  AuditWriter,
  ActionEventPublisher,
  RelationshipWriter,
  LinkTupleMap,
} from './executor/index.js';

export { SideEffectExecutor } from './sideeffects/index.js';

export type {
  WebhookConfig,
  CloudEventConfig,
  CloudEvent,
  EventBus,
  HttpClient,
  HttpResponse,
  HttpRequestOptions,
  SideEffectExecutionResult,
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
