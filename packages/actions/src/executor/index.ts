/**
 * Action executor module.
 *
 * Implements the full action execution pipeline per spec Section 5.3.
 */

export { ActionExecutor } from './action-executor.js';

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
} from './types.js';

export { linkTuples } from './types.js';
export { createdName, namesOfAction, packRules } from './rules.js';
