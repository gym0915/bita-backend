/**
 * [INPUT]: 使用 Drizzle PostgreSQL 类型、注销状态及共享摆盘、食记、营养和任务契约。
 * [OUTPUT]: 定义产品权益版本、订阅周期用量快照、订阅、通知、营销活动、身份限领、月度规则、额度包与用量账本、运营后台管理员与会话、素盘与器物、用户每日活跃、Apple 与开发身份、账号状态、注销任务、任务与整理进度、食谱、食记（含洞洞墙位置角度）、营养快照、媒体、含缓存用量的调用和同步幂等表。
 * [POS]: 迁移和仓储共用。分诊父子任务以候选唯一索引防重。手动编辑按账号与请求编号防重。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { sql } from 'drizzle-orm'
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { generateShortId } from '../lib/short-id.js'
import {
  ACCOUNT_DELETION_STATUSES,
  type AccountDeletionStatus,
  APPLE_REVOKE_STATUSES,
  type AppleRevokeStatus,
} from '../schemas/account-deletion.js'
import { USER_ACTIVITY_SOURCES, type UserActivitySource } from '../schemas/admin.js'
import {
  APNS_ENVIRONMENTS,
  type ApnsEnvironment,
  DEVICE_DISABLED_REASONS,
  DEVICE_PLATFORMS,
  type DeviceDisabledReason,
  type DevicePlatform,
  PUSH_EVENT_TYPES,
  PUSH_OUTBOX_STATUSES,
  PUSH_TARGET_ENTITY_TYPES,
  type PushEventType,
  type PushOutboxStatus,
  type PushPayload,
  type PushTargetEntityType,
} from '../schemas/devices.js'
import { AI_JOB_TYPES, JOB_STATUSES, type JobStatus, type RecipeProgressStage } from '../schemas/jobs.js'
import {
  MEAL_RECOGNITION_INPUT_ROLES,
  MEAL_SOURCE_KINDS,
  type MealInitialInput,
  type MealRecognitionInputRole,
  type MealSourceKind,
  type MealWallPlacement,
} from '../schemas/meal.js'
import {
  MEAL_EDIT_STATUSES,
  MEAL_RECOGNITION_STATUSES,
  type MealEditFollowUpContext,
  type MealEditResponsePayload,
  type MealNutritionSnapshot,
} from '../schemas/meal-nutrition.js'
import {
  MEDIA_ASSET_STATUSES,
  MEDIA_ENTITY_TYPES,
  MEDIA_MIME_TYPES,
  MEDIA_PURPOSES,
  type MediaAssetStatus,
  type MediaEntityType,
  type MediaMimeType,
  type MediaPurpose,
} from '../schemas/media.js'
import type { NormalizedRect, PlatingState } from '../schemas/plating.js'
import {
  PLATING_ASSET_KINDS,
  PLATING_ASSET_STATUSES,
  type PlatingAssetKind,
  type PlatingAssetStatus,
} from '../schemas/plating-assets.js'
import { RECIPE_SCHEMA_VERSION, type RecipeContent } from '../schemas/recipe.js'
import { SYNC_ENTITY_TYPES, SYNC_OPERATIONS, type SyncEntityType, type SyncOperation } from '../schemas/sync.js'
import { USER_QUOTA_ADJUSTMENT_KINDS, type UserQuotaAdjustmentKind } from '../schemas/usage.js'

function enumValues(values: readonly string[]) {
  return sql.join(
    values.map((value) => sql.raw(`'${value}'`)),
    sql`, `,
  )
}

export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    shortId: text('short_id')
      .notNull()
      .$defaultFn(() => generateShortId()),
    appAccountToken: uuid('app_account_token').notNull().defaultRandom().unique(),
    displayName: text('display_name').notNull(),
    status: text('status').notNull().default('active'),
    sessionVersion: integer('session_version').notNull().default(1),
    lastSyncSeq: bigint('last_sync_seq', { mode: 'number' }).notNull().default(0),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('users_short_id_idx').on(table.shortId),
    check('users_short_id_check', sql`${table.shortId} ~ '^[1-9][0-9]{7}$'`),
    check('users_status_check', sql`${table.status} IN ('active', 'deleting', 'deleted')`),
    check('users_last_sync_seq_check', sql`${table.lastSyncSeq} >= 0`),
  ],
)

export const accountDeletionJobs = pgTable(
  'account_deletion_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    provider: text('provider').notNull(),
    status: text('status').$type<AccountDeletionStatus>().notNull().default('cleaning_data'),
    appleRevokeStatus: text('apple_revoke_status').$type<AppleRevokeStatus>().notNull(),
    statusTokenHash: text('status_token_hash').notNull(),
    statusTokenExpiresAt: timestamp('status_token_expires_at', { withTimezone: true }).notNull(),
    attemptCount: integer('attempt_count').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).defaultNow().notNull(),
    lastErrorCode: text('last_error_code'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('account_deletion_jobs_user_id_idx').on(table.userId),
    index('account_deletion_jobs_pending_idx').on(table.nextAttemptAt).where(sql`${table.status} = 'cleaning_data'`),
    check('account_deletion_jobs_status_check', sql`${table.status} IN (${enumValues(ACCOUNT_DELETION_STATUSES)})`),
    check(
      'account_deletion_jobs_revoke_check',
      sql`${table.appleRevokeStatus} IN (${enumValues(APPLE_REVOKE_STATUSES)})`,
    ),
    check('account_deletion_jobs_attempt_count_check', sql`${table.attemptCount} >= 0`),
  ],
)

export const userIdentities = pgTable(
  'user_identities',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    provider: text('provider').notNull(),
    providerSubject: text('provider_subject').notNull(),
    email: text('email'),
    emailVerified: boolean('email_verified').notNull().default(false),
    isPrivateEmail: boolean('is_private_email').notNull().default(false),
    passwordHash: text('password_hash'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check('user_identities_provider_check', sql`${table.provider} IN ('dev_password', 'apple')`),
    uniqueIndex('user_identities_provider_subject_idx').on(table.provider, table.providerSubject),
  ],
)

export const refreshSessions = pgTable(
  'refresh_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    installationId: text('installation_id').notNull(),
    refreshTokenHash: text('refresh_token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedReason: text('revoked_reason'),
    lastRefreshedAt: timestamp('last_refreshed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('refresh_sessions_token_hash_idx').on(table.refreshTokenHash),
    uniqueIndex('refresh_sessions_one_active_per_user_idx').on(table.userId).where(sql`${table.revokedAt} IS NULL`),
    index('refresh_sessions_user_revoked_idx').on(table.userId, table.revokedAt),
  ],
)

export const rotatedRefreshTokens = pgTable('rotated_refresh_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  sessionId: uuid('session_id')
    .notNull()
    .references(() => refreshSessions.id, { onDelete: 'cascade' }),
  rotatedAt: timestamp('rotated_at', { withTimezone: true }).notNull(),
})

export const sessionTakeovers = pgTable(
  'session_takeovers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    installationId: text('installation_id').notNull(),
    targetSessionId: uuid('target_session_id')
      .notNull()
      .references(() => refreshSessions.id),
    expectedSessionVersion: integer('expected_session_version').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('session_takeovers_token_hash_idx').on(table.tokenHash),
    index('session_takeovers_user_installation_consumed_idx').on(table.userId, table.installationId, table.consumedAt),
  ],
)

export const aiJobs = pgTable(
  'ai_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    jobType: text('job_type').$type<(typeof AI_JOB_TYPES)[number]>().notNull(),
    status: text('status').$type<JobStatus>().notNull().default('queued'),
    progressStage: text('progress_stage').$type<RecipeProgressStage>(),
    clientRequestId: uuid('client_request_id').notNull(),
    traceId: text('trace_id'),
    retryOfJobId: uuid('retry_of_job_id').references((): AnyPgColumn => aiJobs.id, { onDelete: 'set null' }),
    parentJobId: uuid('parent_job_id').references((): AnyPgColumn => aiJobs.id),
    parentCandidateId: text('parent_candidate_id'),
    inputPayload: jsonb('input_payload').notNull(),
    resultRecipeId: uuid('result_recipe_id').references((): AnyPgColumn => recipes.id, { onDelete: 'set null' }),
    targetEntityType: text('target_entity_type').$type<SyncEntityType>(),
    targetEntityId: uuid('target_entity_id'),
    resultPayload: jsonb('result_payload'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    attemptCount: integer('attempt_count').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(2),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check('ai_jobs_job_type_check', sql`${table.jobType} IN (${enumValues(AI_JOB_TYPES)})`),
    check(
      'ai_jobs_target_entity_type_check',
      sql`${table.targetEntityType} IS NULL OR ${table.targetEntityType} IN (${enumValues(SYNC_ENTITY_TYPES)})`,
    ),
    check(
      'ai_jobs_status_check',
      sql`${table.status} IN (${sql.join(
        JOB_STATUSES.map((status) => sql.raw(`'${status}'`)),
        sql`, `,
      )})`,
    ),
    check('ai_jobs_attempt_count_check', sql`${table.attemptCount} >= 0`),
    check('ai_jobs_max_attempts_check', sql`${table.maxAttempts} >= 1`),
    uniqueIndex('ai_jobs_user_type_request_idx').on(table.userId, table.jobType, table.clientRequestId),
    uniqueIndex('ai_jobs_parent_candidate_idx')
      .on(table.parentJobId, table.parentCandidateId)
      .where(sql`${table.parentJobId} IS NOT NULL AND ${table.parentCandidateId} IS NOT NULL`),
    index('ai_jobs_user_created_idx').on(table.userId, table.createdAt.desc()),
    index('ai_jobs_user_status_idx').on(table.userId, table.status),
    index('ai_jobs_queued_created_idx').on(table.createdAt).where(sql`${table.status} = 'queued'`),
    index('ai_jobs_processing_started_idx').on(table.startedAt).where(sql`${table.status} = 'processing'`),
    index('ai_jobs_user_target_created_idx').on(
      table.userId,
      table.targetEntityType,
      table.targetEntityId,
      table.createdAt.desc(),
    ),
  ],
)

export const recipes = pgTable(
  'recipes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    sourceJobId: uuid('source_job_id').references((): AnyPgColumn => aiJobs.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    sourceText: text('source_text'),
    schemaVersion: text('schema_version').notNull().default(RECIPE_SCHEMA_VERSION),
    contentJson: jsonb('content_json').$type<RecipeContent>().notNull(),
    revision: integer('revision').notNull().default(1),
    syncSeq: bigint('sync_seq', { mode: 'number' }).notNull(),
    plateSeedId: uuid('plate_seed_id'),
    platingJson: jsonb('plating_json').$type<PlatingState>(),
    pendingStickerBoundsJson: jsonb('pending_sticker_bounds_json').$type<NormalizedRect>(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check('recipes_revision_check', sql`${table.revision} >= 1`),
    check('recipes_sync_seq_check', sql`${table.syncSeq} >= 1`),
    uniqueIndex('recipes_user_sync_seq_idx').on(table.userId, table.syncSeq),
    uniqueIndex('recipes_source_job_id_idx').on(table.sourceJobId).where(sql`${table.sourceJobId} IS NOT NULL`),
    index('recipes_user_updated_idx').on(table.userId, table.updatedAt.desc()),
    index('recipes_user_active_updated_id_idx')
      .on(table.userId, table.updatedAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

export const mediaAssets = pgTable(
  'media_assets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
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
  },
  (table) => [
    check('media_assets_sha256_check', sql`${table.sha256} ~ '^[0-9a-f]{64}$'`),
    check('media_assets_mime_type_check', sql`${table.mimeType} IN (${enumValues(MEDIA_MIME_TYPES)})`),
    check('media_assets_byte_size_check', sql`${table.byteSize} > 0`),
    check('media_assets_width_check', sql`${table.width} > 0`),
    check('media_assets_height_check', sql`${table.height} > 0`),
    check('media_assets_purpose_check', sql`${table.purpose} IN (${enumValues(MEDIA_PURPOSES)})`),
    check('media_assets_status_check', sql`${table.status} IN (${enumValues(MEDIA_ASSET_STATUSES)})`),
    uniqueIndex('media_assets_object_key_idx').on(table.objectKey),
    uniqueIndex('media_assets_user_ready_sha256_idx')
      .on(table.userId, table.sha256)
      .where(sql`${table.status} = 'ready' AND ${table.deletedAt} IS NULL`),
    index('media_assets_user_status_created_idx').on(table.userId, table.status, table.createdAt),
    index('media_assets_pending_storage_delete_idx')
      .on(table.deletedAt)
      .where(sql`${table.status} = 'deleted' AND ${table.storageDeletedAt} IS NULL`),
  ],
)

export const mediaReferences = pgTable(
  'media_references',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    mediaAssetId: uuid('media_asset_id')
      .notNull()
      .references(() => mediaAssets.id),
    entityType: text('entity_type').$type<MediaEntityType>().notNull(),
    entityId: uuid('entity_id').notNull(),
    role: text('role').$type<MediaPurpose>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check('media_references_entity_type_check', sql`${table.entityType} IN (${enumValues(MEDIA_ENTITY_TYPES)})`),
    check('media_references_role_check', sql`${table.role} IN (${enumValues(MEDIA_PURPOSES)})`),
    uniqueIndex('media_references_user_entity_role_idx').on(table.userId, table.entityType, table.entityId, table.role),
    index('media_references_media_asset_id_idx').on(table.mediaAssetId),
  ],
)

export const meals = pgTable(
  'meals',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    mealDate: timestamp('meal_date', { withTimezone: true }).notNull(),
    mealLocalDate: text('meal_local_date').notNull(),
    mealTimezone: text('meal_timezone').notNull(),
    photoTakenAt: timestamp('photo_taken_at', { withTimezone: true }),
    sourceKind: text('source_kind').$type<MealSourceKind>().notNull(),
    title: text('title'),
    recognitionInputRole: text('recognition_input_role').$type<MealRecognitionInputRole>(),
    platingJson: jsonb('plating_json').$type<PlatingState>(),
    pendingStickerBoundsJson: jsonb('pending_sticker_bounds_json').$type<NormalizedRect>(),
    wallPlacementJson: jsonb('wall_placement_json').$type<MealWallPlacement>(),
    currentSnapshotId: uuid('current_snapshot_id').references((): AnyPgColumn => mealNutritionAnalyses.id, {
      onDelete: 'set null',
    }),
    edible: boolean('edible'),
    initialSummary: text('initial_summary'),
    imageRecognitionStatus: text('image_recognition_status').$type<(typeof MEAL_RECOGNITION_STATUSES)[number]>(),
    initialInputJson: jsonb('initial_input_json').$type<MealInitialInput>(),
    revision: integer('revision').notNull().default(1),
    syncSeq: bigint('sync_seq', { mode: 'number' }).notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check('meals_source_kind_check', sql`${table.sourceKind} IN (${enumValues(MEAL_SOURCE_KINDS)})`),
    check(
      'meals_recognition_input_role_check',
      sql`${table.recognitionInputRole} IS NULL OR ${table.recognitionInputRole} IN (${enumValues(MEAL_RECOGNITION_INPUT_ROLES)})`,
    ),
    check('meals_revision_check', sql`${table.revision} >= 1`),
    check('meals_sync_seq_check', sql`${table.syncSeq} >= 1`),
    check('meals_local_date_check', sql`${table.mealLocalDate} ~ '^\\d{4}-\\d{2}-\\d{2}$'`),
    check('meals_timezone_check', sql`length(trim(${table.mealTimezone})) > 0`),
    check(
      'meals_image_recognition_status_check',
      sql`${table.imageRecognitionStatus} IS NULL OR ${table.imageRecognitionStatus} IN (${enumValues(MEAL_RECOGNITION_STATUSES)})`,
    ),
    uniqueIndex('meals_user_sync_seq_idx').on(table.userId, table.syncSeq),
    index('meals_user_meal_date_idx').on(table.userId, table.mealDate.desc()),
    index('meals_user_local_date_idx').on(table.userId, table.mealLocalDate.desc()),
    index('meals_user_active_local_date_id_idx')
      .on(
        table.userId,
        table.mealLocalDate.desc().nullsFirst(),
        table.mealDate.desc().nullsFirst(),
        table.id.desc().nullsFirst(),
      )
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

export const mealNutritionAnalyses = pgTable(
  'meal_nutrition_analyses',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    mealId: uuid('meal_id')
      .notNull()
      .references(() => meals.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    version: integer('version').notNull(),
    previousSnapshotId: uuid('previous_snapshot_id'),
    sourceJobId: uuid('source_job_id').references(() => aiJobs.id, { onDelete: 'set null' }),
    clientRequestId: uuid('client_request_id'),
    formatVersion: integer('format_version').notNull().default(1),
    snapshotJson: jsonb('snapshot_json').$type<MealNutritionSnapshot>().notNull(),
    energyKcal: doublePrecision('energy_kcal'),
    proteinG: doublePrecision('protein_g'),
    fatG: doublePrecision('fat_g'),
    carbsG: doublePrecision('carbs_g'),
    fiberG: doublePrecision('fiber_g'),
    provider: text('provider'),
    modelName: text('model_name'),
    promptVersion: text('prompt_version'),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      name: 'meal_nutrition_analyses_previous_snapshot_id_fk',
      columns: [table.previousSnapshotId],
      foreignColumns: [table.id],
    }),
    check('meal_nutrition_analyses_version_check', sql`${table.version} >= 1`),
    check('meal_nutrition_analyses_format_version_check', sql`${table.formatVersion} >= 1`),
    check('meal_nutrition_analyses_energy_kcal_check', sql`${table.energyKcal} IS NULL OR ${table.energyKcal} >= 0`),
    check('meal_nutrition_analyses_protein_g_check', sql`${table.proteinG} IS NULL OR ${table.proteinG} >= 0`),
    check('meal_nutrition_analyses_fat_g_check', sql`${table.fatG} IS NULL OR ${table.fatG} >= 0`),
    check('meal_nutrition_analyses_carbs_g_check', sql`${table.carbsG} IS NULL OR ${table.carbsG} >= 0`),
    check('meal_nutrition_analyses_fiber_g_check', sql`${table.fiberG} IS NULL OR ${table.fiberG} >= 0`),
    uniqueIndex('meal_nutrition_analyses_user_client_request_idx')
      .on(table.userId, table.clientRequestId)
      .where(sql`${table.clientRequestId} IS NOT NULL`),
    uniqueIndex('meal_nutrition_analyses_meal_active_version_idx')
      .on(table.mealId, table.version)
      .where(sql`${table.deletedAt} IS NULL`),
    index('meal_nutrition_analyses_meal_created_idx').on(table.mealId, table.createdAt),
    index('meal_nutrition_analyses_user_created_idx').on(table.userId, table.createdAt.desc()),
  ],
)

export const mealEdits = pgTable(
  'meal_edits',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    mealId: uuid('meal_id')
      .notNull()
      .references(() => meals.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    sourceJobId: uuid('source_job_id').references(() => aiJobs.id, { onDelete: 'set null' }),
    instructionText: text('instruction_text').notNull(),
    followUpContextJson: jsonb('follow_up_context_json').$type<MealEditFollowUpContext>(),
    status: text('status').$type<(typeof MEAL_EDIT_STATUSES)[number]>().notNull().default('running'),
    baseSnapshotId: uuid('base_snapshot_id')
      .notNull()
      .references(() => mealNutritionAnalyses.id),
    resultSnapshotId: uuid('result_snapshot_id').references(() => mealNutritionAnalyses.id),
    responseJson: jsonb('response_json').$type<MealEditResponsePayload>(),
    errorCode: text('error_code'),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check('meal_edits_instruction_text_check', sql`length(trim(${table.instructionText})) > 0`),
    check('meal_edits_status_check', sql`${table.status} IN (${enumValues(MEAL_EDIT_STATUSES)})`),
    index('meal_edits_meal_created_idx').on(table.mealId, table.createdAt),
    index('meal_edits_user_status_created_idx').on(table.userId, table.status, table.createdAt.desc()),
  ],
)

const syncMutationEntityTypes = ['recipe', 'meal'] as const

export const syncMutations = pgTable(
  'sync_mutations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    clientMutationId: uuid('client_mutation_id').notNull(),
    entityType: text('entity_type').$type<(typeof syncMutationEntityTypes)[number]>().notNull(),
    entityId: uuid('entity_id').notNull(),
    operation: text('operation').$type<SyncOperation>().notNull(),
    resultingRevision: integer('resulting_revision').notNull(),
    resultingSyncSeq: bigint('resulting_sync_seq', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check('sync_mutations_entity_type_check', sql`${table.entityType} IN (${enumValues(syncMutationEntityTypes)})`),
    check(
      'sync_mutations_operation_check',
      sql`${table.operation} IN (${sql.join(
        SYNC_OPERATIONS.map((operation) => sql.raw(`'${operation}'`)),
        sql`, `,
      )})`,
    ),
    check('sync_mutations_resulting_revision_check', sql`${table.resultingRevision} >= 1`),
    check('sync_mutations_resulting_sync_seq_check', sql`${table.resultingSyncSeq} >= 1`),
    uniqueIndex('sync_mutations_user_client_mutation_idx').on(table.userId, table.clientMutationId),
    index('sync_mutations_user_entity_created_idx').on(
      table.userId,
      table.entityType,
      table.entityId,
      table.createdAt.desc().nullsLast(),
    ),
  ],
)

export const promptInvocations = pgTable(
  'prompt_invocations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => aiJobs.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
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
    cacheMissTokens: integer('cache_miss_tokens'),
    cacheHitTokens: integer('cache_hit_tokens'),
    totalTokens: integer('total_tokens'),
    latencyMs: integer('latency_ms').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check('prompt_invocations_attempt_number_check', sql`${table.attemptNumber} >= 1`),
    check('prompt_invocations_status_check', sql`${table.status} IN ('succeeded', 'failed')`),
    check('prompt_invocations_input_tokens_check', sql`${table.inputTokens} >= 0`),
    check('prompt_invocations_output_tokens_check', sql`${table.outputTokens} >= 0`),
    check('prompt_invocations_reasoning_tokens_check', sql`${table.reasoningTokens} >= 0`),
    check('prompt_invocations_cache_miss_tokens_check', sql`${table.cacheMissTokens} >= 0`),
    check('prompt_invocations_cache_hit_tokens_check', sql`${table.cacheHitTokens} >= 0`),
    check('prompt_invocations_total_tokens_check', sql`${table.totalTokens} >= 0`),
    check('prompt_invocations_latency_ms_check', sql`${table.latencyMs} >= 0`),
    uniqueIndex('prompt_invocations_job_attempt_idx').on(table.jobId, table.attemptNumber),
    index('prompt_invocations_user_created_idx').on(table.userId, table.createdAt.desc()),
    index('prompt_invocations_model_created_idx').on(table.model, table.createdAt.desc()),
  ],
)

export const userDevices = pgTable(
  'user_devices',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => refreshSessions.id),
    installationId: text('installation_id').notNull(),
    platform: text('platform').$type<DevicePlatform>().notNull().default('ios'),
    apnsEnvironment: text('apns_environment').$type<ApnsEnvironment>().notNull(),
    bundleId: text('bundle_id').notNull(),
    pushToken: text('push_token').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    disabledReason: text('disabled_reason').$type<DeviceDisabledReason>(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).defaultNow().notNull(),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check('user_devices_platform_check', sql`${table.platform} IN (${enumValues(DEVICE_PLATFORMS)})`),
    check('user_devices_apns_environment_check', sql`${table.apnsEnvironment} IN (${enumValues(APNS_ENVIRONMENTS)})`),
    check(
      'user_devices_disabled_reason_check',
      sql`${table.disabledReason} IS NULL OR ${table.disabledReason} IN (${enumValues(DEVICE_DISABLED_REASONS)})`,
    ),
    check(
      'user_devices_push_token_check',
      sql`length(${table.pushToken}) BETWEEN 64 AND 256 AND ${table.pushToken} ~ '^[0-9a-f]+$'`,
    ),
    uniqueIndex('user_devices_user_installation_idx').on(table.userId, table.installationId),
    index('user_devices_push_token_enabled_idx').on(table.pushToken).where(sql`${table.enabled} = true`),
    index('user_devices_session_id_idx').on(table.sessionId),
  ],
)

export const pushOutbox = pgTable(
  'push_outbox',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    jobId: uuid('job_id')
      .notNull()
      .references(() => aiJobs.id, { onDelete: 'cascade' }),
    eventType: text('event_type').$type<PushEventType>().notNull(),
    targetEntityType: text('target_entity_type').$type<PushTargetEntityType>().notNull(),
    targetEntityId: uuid('target_entity_id').notNull(),
    payloadJson: jsonb('payload_json').$type<PushPayload>().notNull(),
    status: text('status').$type<PushOutboxStatus>().notNull().default('pending'),
    attemptCount: integer('attempt_count').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(4),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).defaultNow().notNull(),
    lastErrorCode: text('last_error_code'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check('push_outbox_event_type_check', sql`${table.eventType} IN (${enumValues(PUSH_EVENT_TYPES)})`),
    check(
      'push_outbox_target_entity_type_check',
      sql`${table.targetEntityType} IN (${enumValues(PUSH_TARGET_ENTITY_TYPES)})`,
    ),
    check('push_outbox_status_check', sql`${table.status} IN (${enumValues(PUSH_OUTBOX_STATUSES)})`),
    check('push_outbox_attempt_count_check', sql`${table.attemptCount} >= 0`),
    check('push_outbox_max_attempts_check', sql`${table.maxAttempts} >= 1`),
    uniqueIndex('push_outbox_job_event_idx').on(table.jobId, table.eventType),
    index('push_outbox_pending_next_attempt_idx').on(table.nextAttemptAt).where(sql`${table.status} = 'pending'`),
  ],
)

export const subscriptions = pgTable(
  'subscriptions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    environment: text('environment').notNull(),
    originalTransactionId: text('original_transaction_id').notNull().unique(),
    latestTransactionId: text('latest_transaction_id').notNull(),
    productId: text('product_id').notNull(),
    status: text('status').notNull(),
    isTrial: boolean('is_trial').notNull().default(false),
    autoRenewStatus: boolean('auto_renew_status').notNull().default(true),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    gracePeriodExpiresAt: timestamp('grace_period_expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastSignedDate: timestamp('last_signed_date', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('subscriptions_provider_check', sql`${table.provider} IN ('apple')`),
    check('subscriptions_environment_check', sql`${table.environment} IN ('sandbox', 'production')`),
    check(
      'subscriptions_status_check',
      sql`${table.status} IN ('active', 'grace_period', 'billing_retry', 'expired', 'revoked')`,
    ),
    index('subscriptions_user_id_idx').on(table.userId),
    index('subscriptions_status_expires_idx').on(table.status, table.expiresAt),
  ],
)

export const appStoreTransactions = pgTable(
  'app_store_transactions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    originalTransactionId: text('original_transaction_id').notNull(),
    transactionId: text('transaction_id').notNull().unique(),
    productId: text('product_id').notNull(),
    environment: text('environment').notNull(),
    offerType: integer('offer_type'),
    purchaseDate: timestamp('purchase_date', { withTimezone: true }).notNull(),
    expiresDate: timestamp('expires_date', { withTimezone: true }),
    revocationDate: timestamp('revocation_date', { withTimezone: true }),
    revocationReason: integer('revocation_reason'),
    signedDate: timestamp('signed_date', { withTimezone: true }).notNull(),
    source: text('source').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('app_store_transactions_environment_check', sql`${table.environment} IN ('sandbox', 'production')`),
    check('app_store_transactions_source_check', sql`${table.source} IN ('client_sync', 'notification', 'reconcile')`),
  ],
)

export const appStoreNotifications = pgTable(
  'app_store_notifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    notificationUuid: text('notification_uuid').notNull().unique(),
    notificationType: text('notification_type').notNull(),
    subtype: text('subtype'),
    environment: text('environment').notNull(),
    originalTransactionId: text('original_transaction_id'),
    signedDate: timestamp('signed_date', { withTimezone: true }).notNull(),
    status: text('status').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('app_store_notifications_environment_check', sql`${table.environment} IN ('sandbox', 'production')`),
    check(
      'app_store_notifications_status_check',
      sql`${table.status} IN ('processed', 'ignored_stale', 'ignored_unknown_user', 'failed')`,
    ),
  ],
)

export const aiUsageLedger = pgTable(
  'ai_usage_ledger',
  {
    voucherId: uuid('voucher_id').references(() => userVouchers.id, { onDelete: 'set null' }),
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    jobId: uuid('job_id')
      .notNull()
      .unique()
      .references(() => aiJobs.id, { onDelete: 'cascade' }),
    jobType: text('job_type').notNull(),
    targetMealId: uuid('target_meal_id'),
    periodKey: text('period_key').notNull(),
    dayKey: text('day_key').notNull(),
    units: integer('units').notNull(),
    status: text('status').notNull(),
    releaseReason: text('release_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    tier: text('tier').notNull(),
  },
  (table) => [
    index('ai_usage_ledger_voucher_idx').on(table.voucherId),
    check('ai_usage_ledger_units_check', sql`${table.units} >= 0`),
    check('ai_usage_ledger_status_check', sql`${table.status} IN ('reserved', 'settled', 'released')`),
    check('ai_usage_ledger_tier_check', sql`${table.tier} IN ('free', 'pro')`),
    index('ai_usage_ledger_user_period_status_idx').on(table.userId, table.periodKey, table.status),
    index('ai_usage_ledger_user_day_type_idx').on(table.userId, table.dayKey, table.jobType, table.status),
    index('ai_usage_ledger_user_meal_type_idx').on(table.userId, table.targetMealId, table.jobType, table.status),
  ],
)

export const adminUsers = pgTable(
  'admin_users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    username: text('username').notNull().unique(),
    passwordHash: text('password_hash').notNull(),
    displayName: text('display_name').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check('admin_users_username_check', sql`length(trim(${table.username})) > 0`),
    check('admin_users_display_name_check', sql`length(trim(${table.displayName})) > 0`),
  ],
)

export const adminSessions = pgTable(
  'admin_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    adminUserId: uuid('admin_user_id')
      .notNull()
      .references(() => adminUsers.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('admin_sessions_admin_user_id_idx').on(table.adminUserId)],
)

export const plainPlates = pgTable(
  'plain_plates',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    code: text('code').notNull().unique(),
    name: text('name').notNull(),
    status: text('status').$type<'active' | 'retired'>().notNull().default('active'),
    sortOrder: integer('sort_order').notNull().default(0),
    objectKey: text('object_key').notNull(),
    imageUrl: text('image_url').notNull(),
    sha256: text('sha256').notNull(),
    mimeType: text('mime_type').notNull(),
    byteSize: integer('byte_size').notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    vesselType: text('vessel_type').notNull().default('plate'),
    shape: text('shape').notNull().default('circle'),
    innerShape: text('inner_shape').default('circle'),
    viewAngle: text('view_angle').notNull().default('top'),
    createdBy: uuid('created_by').references(() => adminUsers.id, { onDelete: 'set null' }),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [check('plain_plates_status_check', sql`${table.status} IN ('active','retired')`)],
)

export const platingAssets = pgTable(
  'plating_assets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    code: text('code').notNull().unique(),
    kind: text('kind').$type<PlatingAssetKind>().notNull().default('complete_plate'),
    name: text('name').notNull(),
    nameEn: text('name_en'),
    status: text('status').$type<PlatingAssetStatus>().notNull().default('published'),
    sortOrder: integer('sort_order').notNull().default(0),
    objectKey: text('object_key').notNull(),
    imageUrl: text('image_url').notNull(),
    thumbObjectKey: text('thumb_object_key'),
    thumbUrl: text('thumb_url'),
    sha256: text('sha256').notNull(),
    mimeType: text('mime_type').notNull(),
    byteSize: integer('byte_size').notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    plainPlateId: uuid('plain_plate_id')
      .notNull()
      .references(() => plainPlates.id, { onDelete: 'restrict' }),
    plainObjectKey: text('plain_object_key'),
    plainImageUrl: text('plain_image_url'),
    plainSha256: text('plain_sha256'),
    textureObjectKey: text('texture_object_key'),
    textureImageUrl: text('texture_image_url'),
    textureSha256: text('texture_sha256'),
    metaJson: jsonb('meta_json').$type<Record<string, unknown>>().notNull().default({}),
    createdBy: uuid('created_by').references(() => adminUsers.id, { onDelete: 'set null' }),
    uploadedAt: timestamp('uploaded_at', { withTimezone: true }).defaultNow().notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('plating_assets_plain_plate_idx').on(table.plainPlateId),
    check('plating_assets_kind_check', sql`${table.kind} IN (${enumValues(PLATING_ASSET_KINDS)})`),
    check('plating_assets_status_check', sql`${table.status} IN (${enumValues(PLATING_ASSET_STATUSES)})`),
    check('plating_assets_sha256_check', sql`${table.sha256} ~ '^[0-9a-f]{64}$'`),
    check(
      'plating_assets_plain_sha256_check',
      sql`${table.plainSha256} IS NULL OR ${table.plainSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'plating_assets_texture_sha256_check',
      sql`${table.textureSha256} IS NULL OR ${table.textureSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check('plating_assets_byte_size_check', sql`${table.byteSize} > 0`),
    check('plating_assets_width_check', sql`${table.width} > 0`),
    check('plating_assets_height_check', sql`${table.height} > 0`),
    index('plating_assets_kind_status_sort_idx').on(table.kind, table.status, table.sortOrder, table.createdAt.desc()),
  ],
)

export const userDailyActivity = pgTable(
  'user_daily_activity',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    activeDate: text('active_date').notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).defaultNow().notNull(),
    lastSource: text('last_source').$type<UserActivitySource>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.activeDate] }),
    index('user_daily_activity_date_user_idx').on(table.activeDate, table.userId),
    check('user_daily_activity_date_check', sql`${table.activeDate} ~ '^\\d{4}-\\d{2}-\\d{2}$'`),
    check('user_daily_activity_source_check', sql`${table.lastSource} IN (${enumValues(USER_ACTIVITY_SOURCES)})`),
  ],
)

export const quotaIdentityFingerprints = pgTable(
  'quota_identity_fingerprints',
  {
    identityHash: text('identity_hash').primaryKey(),
    firstMonthBonusClaimed: boolean('first_month_bonus_claimed').notNull().default(true),
    lastPeriodKey: text('last_period_key').notNull(),
    lastPeriodFreeUsed: integer('last_period_free_used').notNull().default(0),
    deletionCount: integer('deletion_count').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check('quota_identity_fingerprints_hash_check', sql`${table.identityHash} ~ '^[0-9a-f]{64}$'`),
    check('quota_identity_fingerprints_period_key_check', sql`${table.lastPeriodKey} ~ '^\\d{4}-\\d{2}$'`),
    check('quota_identity_fingerprints_free_used_check', sql`${table.lastPeriodFreeUsed} >= 0`),
    check('quota_identity_fingerprints_deletion_count_check', sql`${table.deletionCount} >= 1`),
  ],
)

export const userQuotaAdjustments = pgTable(
  'user_quota_adjustments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<UserQuotaAdjustmentKind>().notNull(),
    periodKey: text('period_key'),
    units: integer('units').notNull().default(0),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('user_quota_adjustments_user_kind_period_idx').on(table.userId, table.kind, table.periodKey),
    check('user_quota_adjustments_kind_check', sql`${table.kind} IN (${enumValues(USER_QUOTA_ADJUSTMENT_KINDS)})`),
    check('user_quota_adjustments_units_check', sql`${table.units} >= 0`),
    check(
      'user_quota_adjustments_period_key_check',
      sql`${table.periodKey} IS NULL OR ${table.periodKey} ~ '^\\d{4}-\\d{2}$'`,
    ),
    check(
      'user_quota_adjustments_kind_invariant_check',
      sql`(${table.kind} = 'carryover_free_usage' AND ${table.periodKey} IS NOT NULL) OR (${table.kind} = 'revoke_first_month_bonus' AND ${table.units} = 0)`,
    ),
  ],
)

export const marketingCampaigns = pgTable(
  'marketing_campaigns',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    code: text('code').notNull().unique(),
    name: text('name').notNull(),
    description: text('description'),
    status: text('status').notNull().default('draft'),
    targetTiers: text('target_tiers').array().notNull().default(sql`ARRAY['free']::text[]`),
    proPlans: text('pro_plans').array().notNull().default(sql`ARRAY[]::text[]`),
    targetShortIds: text('target_short_ids').array().notNull().default(sql`ARRAY[]::text[]`),
    maxRecipients: integer('max_recipients').notNull().default(1000),
    maxUnits: integer('max_units').notNull().default(100000),
    audienceType: text('audience_type').notNull().default('new_user'),
    triggerEvent: text('trigger_event').notNull().default('user_registered'),
    activationMode: text('activation_mode').notNull().default('auto_on_grant'),
    campaignStartsAt: timestamp('campaign_starts_at', { withTimezone: true }),
    campaignEndsAt: timestamp('campaign_ends_at', { withTimezone: true }),
    rewardType: text('reward_type').notNull().default('ai_quota_pack'),
    rewardPayload: jsonb('reward_payload').$type<{ units: number }>().notNull(),
    rewardValidityDays: integer('reward_validity_days'),
    perUserLimit: integer('per_user_limit').notNull().default(1),
    antiAbuseScope: text('anti_abuse_scope').notNull().default('identity_fingerprint'),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    deletedGrantedUsers: integer('deleted_granted_users').notNull().default(0),
    deletedActivatedUsers: integer('deleted_activated_users').notNull().default(0),
    deletedGrantedUnits: integer('deleted_granted_units').notNull().default(0),
    deletedSettledUnits: integer('deleted_settled_units').notNull().default(0),
    deletedReleasedUnits: integer('deleted_released_units').notNull().default(0),
    deletedExhaustedUsers: integer('deleted_exhausted_users').notNull().default(0),
    deletedExpiredUsers: integer('deleted_expired_users').notNull().default(0),
    createdBy: uuid('created_by').references(() => adminUsers.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('marketing_campaigns_code_check', sql`${t.code} ~ '^[a-z0-9][a-z0-9_-]{1,63}$'`),
    check('marketing_campaigns_name_check', sql`length(trim(${t.name})) between 1 and 100`),
    check('marketing_campaigns_description_check', sql`length(${t.description})<=500`),
    check('marketing_campaigns_status_check', sql`${t.status} in ('draft','published','paused','ended')`),
    check(
      'marketing_campaigns_audience_check',
      sql`${t.audienceType} in ('new_user','all','returning','specific_users')`,
    ),
    check(
      'marketing_campaigns_event_check',
      sql`${t.triggerEvent} in ('user_registered','user_login','trial_started','first_paid','paid_renewal','first_meal_logged','first_recipe_created','manual_claim','admin_grant')`,
    ),
    check(
      'marketing_campaigns_activation_check',
      sql`${t.activationMode} in ('auto_on_grant','auto_on_first_use','manual_claim')`,
    ),
    check('marketing_campaigns_reward_check', sql`${t.rewardType} in ('ai_quota_pack','plate_unlock','pro_trial')`),
    check('marketing_campaigns_days_check', sql`${t.rewardValidityDays} between 1 and 3650`),
    check('marketing_campaigns_limit_check', sql`${t.perUserLimit}>=1 AND ${t.maxRecipients}>0 AND ${t.maxUnits}>0`),
    check('marketing_campaigns_scope_check', sql`${t.antiAbuseScope} in ('identity_fingerprint','user')`),
    check('marketing_campaigns_window_check', sql`${t.campaignEndsAt}>=${t.campaignStartsAt}`),
    check('marketing_campaigns_deleted_granted_users_check', sql`${t.deletedGrantedUsers}>=0`),
    check('marketing_campaigns_deleted_activated_users_check', sql`${t.deletedActivatedUsers}>=0`),
    check('marketing_campaigns_deleted_granted_units_check', sql`${t.deletedGrantedUnits}>=0`),
    check('marketing_campaigns_deleted_settled_units_check', sql`${t.deletedSettledUnits}>=0`),
    check('marketing_campaigns_deleted_released_units_check', sql`${t.deletedReleasedUnits}>=0`),
    check('marketing_campaigns_deleted_exhausted_users_check', sql`${t.deletedExhaustedUsers}>=0`),
    check('marketing_campaigns_deleted_expired_users_check', sql`${t.deletedExpiredUsers}>=0`),
  ],
)

export const monthlyQuotaRules = pgTable(
  'monthly_quota_rules',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tier: text('tier').notNull(),
    effectivePeriodKey: text('effective_period_key').notNull(),
    monthlyUnits: integer('monthly_units').notNull(),
    status: text('status').notNull(),
    note: text('note'),
    createdBy: uuid('created_by').references(() => adminUsers.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('monthly_quota_rules_tier_check', sql`${t.tier} in ('free','pro')`),
    check('monthly_quota_rules_units_check', sql`${t.monthlyUnits} between 0 and 100000`),
    check('monthly_quota_rules_status_check', sql`${t.status} in ('active','scheduled','cancelled','superseded')`),
    check('monthly_quota_rules_note_check', sql`length(${t.note})<=200`),
    check('monthly_quota_rules_period_check', sql`${t.effectivePeriodKey} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
    uniqueIndex('monthly_quota_rules_candidate_idx')
      .on(t.tier, t.effectivePeriodKey)
      .where(sql`${t.status} in ('active','scheduled')`),
  ],
)

export const userVouchers = pgTable(
  'user_vouchers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sourceKind: text('source_kind').notNull(),
    campaignId: uuid('campaign_id').references(() => marketingCampaigns.id, { onDelete: 'restrict' }),
    monthlyRuleId: uuid('monthly_rule_id').references(() => monthlyQuotaRules.id, { onDelete: 'set null' }),
    tierScope: text('tier_scope'),
    periodKey: text('period_key'),
    grantEventKey: text('grant_event_key'),
    grantedBy: uuid('granted_by').references(() => adminUsers.id, { onDelete: 'set null' }),
    grantReason: text('grant_reason'),
    subscriptionCycleKey: text('subscription_cycle_key'),
    grantSeq: integer('grant_seq').notNull().default(1),
    status: text('status').notNull(),
    rewardType: text('reward_type').notNull().default('ai_quota_pack'),
    totalUnits: integer('total_units').notNull(),
    reservedUnits: integer('reserved_units').notNull().default(0),
    usedUnits: integer('used_units').notNull().default(0),
    validityDays: integer('validity_days'),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      'user_vouchers_source_check',
      sql`${t.sourceKind} in ('campaign','monthly_reset','trial','pro_subscription_cycle')`,
    ),
    check('user_vouchers_tier_check', sql`${t.tierScope} in ('free','pro')`),
    uniqueIndex('user_vouchers_campaign_event_idx').on(t.campaignId, t.userId, t.grantEventKey),
    check('user_vouchers_seq_check', sql`${t.grantSeq}>=1`),
    check(
      'user_vouchers_status_check',
      sql`${t.status} in ('pending_activation','active','exhausted','expired','revoked')`,
    ),
    check(
      'user_vouchers_units_check',
      sql`${t.totalUnits}>=0 and ${t.reservedUnits}>=0 and ${t.usedUnits}>=0 and ${t.usedUnits}+${t.reservedUnits}<=${t.totalUnits}`,
    ),
    check(
      'user_vouchers_origin_check',
      sql`(${t.sourceKind}='campaign' and ${t.campaignId} is not null and ${t.periodKey} is null and ${t.tierScope} is null) or (${t.sourceKind}='monthly_reset' and ${t.campaignId} is null and ${t.periodKey} is not null and ${t.tierScope} is not null) or (${t.sourceKind} in ('trial','pro_subscription_cycle') and ${t.tierScope}='pro' and ${t.periodKey} is null and ${t.campaignId} is null and ${t.expiresAt} is not null)`,
    ),
    check('user_vouchers_period_check', sql`${t.periodKey} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
    uniqueIndex('user_vouchers_campaign_idx')
      .on(t.campaignId, t.userId, t.grantSeq)
      .where(sql`${t.sourceKind}='campaign'`),
    uniqueIndex('user_vouchers_month_idx')
      .on(t.userId, t.periodKey, t.tierScope)
      .where(sql`${t.sourceKind}='monthly_reset'`),
    uniqueIndex('user_vouchers_cycle_idx').on(t.userId, t.subscriptionCycleKey),
    check(
      'user_vouchers_cycle_check',
      sql`(${t.sourceKind} in ('trial','pro_subscription_cycle')) = (${t.subscriptionCycleKey} is not null)`,
    ),
    index('user_vouchers_available_idx').on(t.userId, t.status, t.expiresAt),
    index('user_vouchers_grants_idx').on(t.campaignId, t.status, t.grantedAt.desc()),
  ],
)

export const campaignIdentityClaims = pgTable(
  'campaign_identity_claims',
  {
    campaignId: uuid('campaign_id')
      .references(() => marketingCampaigns.id, { onDelete: 'restrict' })
      .notNull(),
    identityHash: text('identity_hash').notNull(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.campaignId, t.identityHash] })],
)

export const subscriptionCycleUsage = pgTable(
  'subscription_cycle_usage',
  {
    cycleHash: text('cycle_hash').primaryKey(),
    version: text('version').notNull().default('v1'),
    totalUnits: integer('total_units').notNull(),
    usedUnits: integer('used_units').notNull(),
    reservedUnits: integer('reserved_units').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('cycle_expiry_idx').on(t.expiresAt),
    check(
      'cycle_usage_bounds',
      sql`${t.usedUnits} >= 0 and ${t.reservedUnits} >= 0 and ${t.usedUnits} + ${t.reservedUnits} <= ${t.totalUnits}`,
    ),
  ],
)

export const entitlementVersions = pgTable(
  'entitlement_versions',
  {
    environment: text('environment').notNull(),
    productId: text('product_id').notNull(),
    version: text('version').notNull(),
    from: timestamp('effective_from', { withTimezone: true }).notNull(),
    until: timestamp('effective_until', { withTimezone: true }),
    terms: jsonb('terms')
      .$type<{
        trialQuota: number
        paidQuota: number
        maxJobs: number
        maxSelection: number
        maxBurst: number
        dailyEdits: number
        nutritionStatsScope: 'full_history'
        plateSkins: 'all'
        cycle: 'monthly' | 'yearly'
      }>()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.productId, t.version] }),
    check('entitlement_version_period', sql`${t.until} is null or ${t.until}>${t.from}`),
  ],
)
