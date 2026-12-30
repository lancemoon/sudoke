/** Public kernel entry — apps (domain·assembly) import only from here as '@sudoke/kernel'.
 * Kernel files import each other via relative paths (this gate exists for apps).
 * The list is explicit on purpose: the process-state plumbing (KernelState·defaultKernelState·
 * freshKernelState·sealFor·assertOpenFor) is not part of the app surface. There is exactly one kernel
 * per process; tests reset it in place with resetKernelForTests. */

// vocabulary — definitions, identities, the undo contract, refusals
export { GateError, STAGE_NAMES, UNDO_UNAVAILABLE_CATEGORIES } from './types.js'
export type { CommandDefinition, DomainEvent, ErrorCodeDefinition, Identity, QueryDefinition, QueryFrame, RecoveryAction, RecoveryHint, Role, TransitionRule } from './types.js'
export type { ContentErasure, EventOperationMeta, ContractMeta, ContractResponseMeta, CatalogChangeRecord, CatalogRelease, CatalogRevisions } from './types.js'
export type { EventTranslation, EventUndoPolicy, UndoUnavailableCategory, SourceEvent, SourceOperation, UndoPlan, UndoPlanChange, UndoPlanLoss, UndoPlanBlocker, UndoHandler, UndoPreview } from './types.js'

// contracts — what a field holds
export { personal, secret } from './contract-shape.js'

// assembly — what the app registers, and the check-then-seal that completes it
export { registerStorage, storageOf, db, outsideLedger } from './storage.js'
export type { AttemptLogCapability, AttemptRow, AttemptRowFilter, ContentRewriteCapability, EventContentRow, ForeignKeyEffect, IdempotencyHit, LedgerRow, LedgerRowFilter, OperationLedgerCapability, SqlDialect, SqlStatement, StoragePort, StorageSchemaStatus, StoredDelegation, StoredResultRow, TableActivityCapability } from './storage.js'
export { registerKernelOptions, BATCH_MAX_ITEMS_CEILING } from './options.js'
export type { KernelOptions } from './options.js'
export { registerRefusalObserver } from './refusal-observer.js'
export type { ObservedRefusal, RefusalObserver } from './refusal-observer.js'
export { registerAppPolicy, appPolicy } from './policy.js'
export type { AppPolicy, PolicyRefusal } from './policy.js'
export { registerAppProjector, domainEventBefore, eventPayloadBefore, rebuildProjections, verifyProjectionTables, verifyTableGroups } from './projections.js'
export type { AppProjector, ProjectContext, ProjectionHandler, ProjectionRules, ProjectionTableMismatch, RuleTables, TableGroupDifference } from './projections.js'
export { verifyEventTranslations } from './event-translations.js'
export type { EventTranslationIssue, EventTranslationProblem } from './event-translations.js'
export { projectionTableGroups } from './projection-tables.js'
export type { ProjectionTableGroup } from './projection-tables.js'
export { enableTableCheck } from './table-check.js'
export { registerAppProtocol, protocolPreamble, PROTOCOL_BATCH, PROTOCOL_DELEGATION_TOKENS, PROTOCOL_EVENT_SUBSCRIPTION, PROTOCOL_LARGE_JOBS } from './protocol.js'
export { registerRoles, registerCommand, lookupCommand, allCommands, inputShapeOf, registerQuery, lookupQuery, allQueries } from './registry.js'
export { registerTransitionMachine, transitionRulesOf, allTransitionMachines, registerEventContracts, eventContractOf, allEventContractTypes, registerEventVersions, eventVersionOf, allEventVersions, registerEventTranslations } from './registry.js'
export { registerErrorCodes, errorCodeOf, allErrorCodes, registerCatalogRelease } from './registry.js'
export { registerUndoHandler, registerUndoPolicies, registerUndoReadGate, undoPolicyOf, undoHandlerOf, undoReadGateOf, allUndoPolicies } from './registry.js'
export { registerFieldUndo, registerUndoTouches } from './field-undo.js'
export type { FieldUndoDeclaration, FieldUndoEvent } from './field-undo.js'
export { catalogConsistencyErrors, completeAssembly, sealRegistries } from './assembly.js'
export { assemblyDiagnostics, registerAssemblyDiagnostic } from './diagnostics.js'
export type { AssemblyDiagnostic } from './diagnostics.js'
export { registriesSealed, resetKernelForTests } from './state.js'
export { KERNEL_VERSION } from './version.js'

// identity — who an id stands for now. How somebody proved to be it (a password, a token) is @sudoke/identity's, or the app's own
export { registerIdentitySource, loadIdentity, currentIdentityOf, unauthenticated } from './identity.js'
export type { IdentityAccount, IdentitySource } from './identity.js'

// execution — writes, reads, undo
export { executeCommand, executeBatch } from './gate.js'
export type { ExecutionRefusal, ExecutionResult, ExecutionSuccess } from './gate-results.js'
export { REQUEST_KEY_MAX_LENGTH } from './request-options.js'
export { contractViolations, executeQuery, queryAccessRefusalOf, scopeViolations } from './queries.js'
export type { QueryOutcome, QueryRefusal } from './queries.js'
export { previewUndo, executeUndo, undoStatus, UNDO_STATUS_MAX_SEQS } from './undo.js'
export type { UndoStatusRow } from './undo.js'
export { readLedger, readDomainEvent, readLatestDomainEvent, readDomainEventsAfter, maskSecrets } from './ledger.js'
export type { DomainEventReadRow, LedgerReadRow } from './ledger.js'
export { readAttempts, pruneAttempts } from './attempts.js'
export type { AttemptReadRow, AttemptResult } from './attempts.js'
export { erasePersonalContent, dropRetiredContent } from './content-erasure.js'
export type { ContentCounts, ContentSelection, PersonalContentCounts, RetiredContentCounts, RetiredFields } from './content-erasure.js'

// the published catalog, its revisions and its releases
export { buildCatalogDocument, catalogMeta, visibleCatalogMeta, catalogStatus, catalogChanges, catalogRevisionOf, commandRevisionOf, queryRevisionOf, viewRevisionOf, commandContractShape, queryContractShape, eventContractShape, computeCatalogRevisions, responseMetaOf, PROTOCOL_VERSION } from './catalog.js'
export { describeShape } from './contract-shape.js'
export { roleAllowsCommand, assuranceAllows, delegationGrantOf, delegationScopeEntries, commandAccessOf, queryAccessOf, visibleQueriesFor, visibleTransitionMachinesFor } from './visibility.js'
export type { CommandAccess, CommandRestriction, DelegationGrant, QueryAccess } from './visibility.js'
export { buildCatalogInventory, CATALOG_INVENTORY_FORMAT } from './inventory.js'
export type { CatalogInventory } from './inventory.js'
export { structuralBreakingChanges } from './contract-diff.js'
export { releaseManifestNotes, validateReleaseManifest } from './releases.js'
export type { CatalogReleaseManifest, ReleaseManifestContract, ReleaseManifestEvent } from './releases.js'

// surface tools — what a surface written by hand (a REST route, an MCP server) needs to answer in the kernel's words. @sudoke/mcp is built from these and the lists above
export { refusalShapeOf, toGateError } from './gate-results.js'
export { batchMaxItems } from './options.js'
export { commandAccessRefusalOf } from './visibility.js'
