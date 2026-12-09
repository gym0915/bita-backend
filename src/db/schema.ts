/**
 * [INPUT]: 使用 Drizzle PostgreSQL 类型和业务枚举与内容契约。
 * [OUTPUT]: 定义认证、任务、食谱、食记、媒体、调用与同步幂等表。
 * [POS]: 迁移和仓储共用。按账号约束同步序号、幂等键和媒体复用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { sql } from 'drizzle-orm'
import { type AnyPgColumn, bigint, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { JOB_STATUSES, type JobStatus } from '../schemas/jobs.js'
import { MEAL_RECOGNITION_INPUT_ROLES, MEAL_SOURCE_KINDS, type MealPlatingState, type MealRecognitionInputRole, type MealSourceKind, type NormalizedRect } from '../schemas/meal.js'
import { MEDIA_ASSET_STATUSES, MEDIA_ENTITY_TYPES, MEDIA_MIME_TYPES, MEDIA_PURPOSES, type MediaAssetStatus, type MediaEntityType, type MediaMimeType, type MediaPurpose } from '../schemas/media.js'
import { RECIPE_SCHEMA_VERSION, type RecipeContent } from '../schemas/recipe.js'
import { SYNC_OPERATIONS, type SyncOperation } from '../schemas/sync.js'

function enumValues(values: readonly string[]) {
  return sql.join(values.map((value) => sql.raw(`'${value}'`)), sql`, `)
}

export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  displayName: text('display_name').notNull(),
  status: text('status').notNull().default('active'),
  sessionVersion: integer('session_version').notNull().default(1),
  lastSyncSeq: bigint('last_sync_seq', { mode: 'number' }).notNull().default(0),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  check('users_last_sync_seq_check', sql`${table.lastSyncSeq} >= 0`),
])

export const userIdentities = pgTable('user_identities', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  provider: text('provider').notNull(),
  providerSubject: text('provider_subject').notNull(),
  passwordHash: text('password_hash'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex('user_identities_provider_subject_idx').on(table.provider, table.providerSubject),
])

export const refreshSessions = pgTable('refresh_sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  installationId: text('installation_id').notNull(),
  refreshTokenHash: text('refresh_token_hash').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedReason: text('revoked_reason'),
  lastRefreshedAt: timestamp('last_refreshed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex('refresh_sessions_token_hash_idx').on(table.refreshTokenHash),
  uniqueIndex('refresh_sessions_one_active_per_user_idx').on(table.userId).where(sql`${table.revokedAt} IS NULL`),
  index('refresh_sessions_user_revoked_idx').on(table.userId, table.revokedAt),
])

export const rotatedRefreshTokens = pgTable('rotated_refresh_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  sessionId: uuid('session_id').notNull().references(() => refreshSessions.id, { onDelete: 'cascade' }),
  rotatedAt: timestamp('rotated_at', { withTimezone: true }).notNull(),
})

export const sessionTakeovers = pgTable('session_takeovers', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  installationId: text('installation_id').notNull(),
  targetSessionId: uuid('target_session_id').notNull().references(() => refreshSessions.id),
  expectedSessionVersion: integer('expected_session_version').notNull(),
  tokenHash: text('token_hash').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex('session_takeovers_token_hash_idx').on(table.tokenHash),
  index('session_takeovers_user_installation_consumed_idx').on(table.userId, table.installationId, table.consumedAt),
])

export const aiJobs = pgTable('ai_jobs', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  jobType: text('job_type').notNull(),
  status: text('status').$type<JobStatus>().notNull().default('queued'),
  clientRequestId: uuid('client_request_id').notNull(),
  retryOfJobId: uuid('retry_of_job_id').references((): AnyPgColumn => aiJobs.id, { onDelete: 'set null' }),
  inputPayload: jsonb('input_payload').notNull(),
  resultRecipeId: uuid('result_recipe_id').references((): AnyPgColumn => recipes.id, { onDelete: 'set null' }),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  attemptCount: integer('attempt_count').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(2),
  startedAt: timestamp('started_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  check('ai_jobs_status_check', sql`${table.status} IN (${sql.join(JOB_STATUSES.map((status) => sql.raw(`'${status}'`)), sql`, `)})`),
  check('ai_jobs_attempt_count_check', sql`${table.attemptCount} >= 0`),
  check('ai_jobs_max_attempts_check', sql`${table.maxAttempts} >= 1`),
  uniqueIndex('ai_jobs_user_type_request_idx').on(table.userId, table.jobType, table.clientRequestId),
  index('ai_jobs_user_created_idx').on(table.userId, table.createdAt.desc()),
  index('ai_jobs_user_status_idx').on(table.userId, table.status),
])

export const recipes = pgTable('recipes', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  sourceJobId: uuid('source_job_id').references((): AnyPgColumn => aiJobs.id, { onDelete: 'set null' }),
  title: text('title').notNull(),
  sourceText: text('source_text'),
  schemaVersion: text('schema_version').notNull().default(RECIPE_SCHEMA_VERSION),
  contentJson: jsonb('content_json').$type<RecipeContent>().notNull(),
  revision: integer('revision').notNull().default(1),
  syncSeq: bigint('sync_seq', { mode: 'number' }).notNull(),
  plateSeedId: uuid('plate_seed_id'),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  check('recipes_revision_check', sql`${table.revision} >= 1`),
  check('recipes_sync_seq_check', sql`${table.syncSeq} >= 1`),
  uniqueIndex('recipes_user_sync_seq_idx').on(table.userId, table.syncSeq),
  uniqueIndex('recipes_source_job_id_idx').on(table.sourceJobId).where(sql`${table.sourceJobId} IS NOT NULL`),
  index('recipes_user_updated_idx').on(table.userId, table.updatedAt.desc()),
])

export const mediaAssets = pgTable('media_assets', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  objectKey: text('object_key').notNull(),
  sha256: text('sha256').notNull(),
  mimeType: text('mime_type').$type<MediaMimeType>().notNull(),
  byteSize: integer('byte_size').notNull(),
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  purpose: text('purpose').$type<MediaPurpose>().notNull(),
  status: text('status').$type<MediaAssetStatus>().notNull().default('pending'),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  storageDeletedAt: timestamp('storage_deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  check('media_assets_sha256_check', sql`${table.sha256} ~ '^[0-9a-f]{64}$'`),
  check('media_assets_mime_type_check', sql`${table.mimeType} IN (${enumValues(MEDIA_MIME_TYPES)})`),
  check('media_assets_byte_size_check', sql`${table.byteSize} > 0`),
  check('media_assets_width_check', sql`${table.width} > 0`),
  check('media_assets_height_check', sql`${table.height} > 0`),
  check('media_assets_purpose_check', sql`${table.purpose} IN (${enumValues(MEDIA_PURPOSES)})`),
  check('media_assets_status_check', sql`${table.status} IN (${enumValues(MEDIA_ASSET_STATUSES)})`),
  uniqueIndex('media_assets_object_key_idx').on(table.objectKey),
  uniqueIndex('media_assets_user_ready_sha256_idx').on(table.userId, table.sha256)
    .where(sql`${table.status} = 'ready' AND ${table.deletedAt} IS NULL`),
  index('media_assets_user_status_created_idx').on(table.userId, table.status, table.createdAt),
  index('media_assets_pending_storage_delete_idx').on(table.deletedAt)
    .where(sql`${table.status} = 'deleted' AND ${table.storageDeletedAt} IS NULL`),
])

export const mediaReferences = pgTable('media_references', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  mediaAssetId: uuid('media_asset_id').notNull().references(() => mediaAssets.id),
  entityType: text('entity_type').$type<MediaEntityType>().notNull(),
  entityId: uuid('entity_id').notNull(),
  role: text('role').$type<MediaPurpose>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  check('media_references_entity_type_check', sql`${table.entityType} IN (${enumValues(MEDIA_ENTITY_TYPES)})`),
  check('media_references_role_check', sql`${table.role} IN (${enumValues(MEDIA_PURPOSES)})`),
  uniqueIndex('media_references_user_entity_role_idx').on(table.userId, table.entityType, table.entityId, table.role),
  index('media_references_media_asset_id_idx').on(table.mediaAssetId),
])

export const meals = pgTable('meals', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  mealDate: timestamp('meal_date', { withTimezone: true }).notNull(),
  sourceKind: text('source_kind').$type<MealSourceKind>().notNull(),
  title: text('title'),
  recognitionInputRole: text('recognition_input_role').$type<MealRecognitionInputRole>(),
  platingJson: jsonb('plating_json').$type<MealPlatingState>(),
  pendingStickerBoundsJson: jsonb('pending_sticker_bounds_json').$type<NormalizedRect>(),
  revision: integer('revision').notNull().default(1),
  syncSeq: bigint('sync_seq', { mode: 'number' }).notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  check('meals_source_kind_check', sql`${table.sourceKind} IN (${enumValues(MEAL_SOURCE_KINDS)})`),
  check('meals_recognition_input_role_check', sql`${table.recognitionInputRole} IS NULL OR ${table.recognitionInputRole} IN (${enumValues(MEAL_RECOGNITION_INPUT_ROLES)})`),
  check('meals_revision_check', sql`${table.revision} >= 1`),
  check('meals_sync_seq_check', sql`${table.syncSeq} >= 1`),
  uniqueIndex('meals_user_sync_seq_idx').on(table.userId, table.syncSeq),
  index('meals_user_meal_date_idx').on(table.userId, table.mealDate.desc()),
])

const syncMutationEntityTypes = ['recipe', 'meal'] as const

export const syncMutations = pgTable('sync_mutations', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  clientMutationId: uuid('client_mutation_id').notNull(),
  entityType: text('entity_type').$type<typeof syncMutationEntityTypes[number]>().notNull(),
  entityId: uuid('entity_id').notNull(),
  operation: text('operation').$type<SyncOperation>().notNull(),
  resultingRevision: integer('resulting_revision').notNull(),
  resultingSyncSeq: bigint('resulting_sync_seq', { mode: 'number' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  check('sync_mutations_entity_type_check', sql`${table.entityType} IN (${enumValues(syncMutationEntityTypes)})`),
  check('sync_mutations_operation_check', sql`${table.operation} IN (${sql.join(SYNC_OPERATIONS.map((operation) => sql.raw(`'${operation}'`)), sql`, `)})`),
  check('sync_mutations_resulting_revision_check', sql`${table.resultingRevision} >= 1`),
  check('sync_mutations_resulting_sync_seq_check', sql`${table.resultingSyncSeq} >= 1`),
  uniqueIndex('sync_mutations_user_client_mutation_idx').on(table.userId, table.clientMutationId),
  index('sync_mutations_user_entity_created_idx').on(table.userId, table.entityType, table.entityId, table.createdAt.desc().nullsLast()),
])

export const promptInvocations = pgTable('prompt_invocations', {
  id: uuid('id').defaultRandom().primaryKey(),
  jobId: uuid('job_id').notNull().references(() => aiJobs.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  jobType: text('job_type').notNull(),
  attemptNumber: integer('attempt_number').notNull(),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  promptVersion: text('prompt_version').notNull(),
  providerRequestId: text('provider_request_id'),
  status: text('status').$type<'succeeded' | 'failed'>().notNull(),
  errorCode: text('error_code'),
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  reasoningTokens: integer('reasoning_tokens'),
  totalTokens: integer('total_tokens'),
  latencyMs: integer('latency_ms').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  check('prompt_invocations_attempt_number_check', sql`${table.attemptNumber} >= 1`),
  check('prompt_invocations_status_check', sql`${table.status} IN ('succeeded', 'failed')`),
  check('prompt_invocations_input_tokens_check', sql`${table.inputTokens} >= 0`),
  check('prompt_invocations_output_tokens_check', sql`${table.outputTokens} >= 0`),
  check('prompt_invocations_reasoning_tokens_check', sql`${table.reasoningTokens} >= 0`),
  check('prompt_invocations_total_tokens_check', sql`${table.totalTokens} >= 0`),
  check('prompt_invocations_latency_ms_check', sql`${table.latencyMs} >= 0`),
  uniqueIndex('prompt_invocations_job_attempt_idx').on(table.jobId, table.attemptNumber),
  index('prompt_invocations_user_created_idx').on(table.userId, table.createdAt.desc()),
  index('prompt_invocations_model_created_idx').on(table.model, table.createdAt.desc()),
])
