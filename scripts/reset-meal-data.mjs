// [INPUT] Node.js, pg, S3, and an explicit development or staging target.
// [OUTPUT] Preview by default. Delete only application data and media on explicit request.
// [POS] Offline maintenance. Stop writers before applying. Never target production.
import { DeleteObjectCommand, paginateListObjectsV2, S3Client } from '@aws-sdk/client-s3'
import pg from 'pg'

const [target, action, ...extra] = process.argv.slice(2)
const staging = target === 'staging'
if (!['local', 'staging'].includes(target) || extra.length || (action && action !== '--apply')) {
  throw new Error('Usage: node reset-meal-data.mjs local|staging [--apply]')
}
const env = process.env
const dbName = staging ? 'bita_staging' : 'bita_dev'
const bucket = staging ? 'bita-media-staging' : 'bita-dev'
const url = new URL(env.DATABASE_URL)
const endpoint = new URL(env.S3_INTERNAL_ENDPOINT)
const expectedHosts = staging ? ['bita-postgres-1', 'host.docker.internal'] : ['127.0.0.1', 'localhost']
if (
  !expectedHosts.includes(url.hostname) ||
  url.pathname !== '/' + dbName ||
  url.search ||
  env.S3_BUCKET !== bucket ||
  (staging
    ? !['https://oss-cn-shanghai-internal.aliyuncs.com', 'https://oss-cn-shanghai.aliyuncs.com'].includes(
        endpoint.origin,
      )
    : !['http://127.0.0.1:8333', 'http://localhost:8333'].includes(endpoint.origin)) ||
  endpoint.href !== endpoint.origin + '/'
) {
  throw new Error('数据库地址或图片桶与指定环境不符，已停止')
}
const db = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 5000 })
const s3 = new S3Client({
  region: env.S3_REGION || 'us-east-1',
  endpoint: endpoint.href,
  credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
  forcePathStyle: env.S3_FORCE_PATH_STYLE !== 'false',
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
})
const tables = [
  'push_outbox',
  'prompt_invocations',
  'meal_edits',
  'meal_nutrition_analyses',
  'meals',
  'media_references',
  'media_assets',
  'recipes',
  'sync_mutations',
  'ai_jobs',
]
const queues = [
  'recipe_generate',
  'recipe_triage',
  'meal_image_analysis',
  'plating_recognition',
  'recipe_nutrition',
  'meal_edit',
]
const mediaKey = /^users\/[\da-f-]{36}\/media\/[\da-f-]{36}\.[a-z0-9]+$/i
async function listMedia() {
  const keys = new Set()
  for await (const page of paginateListObjectsV2(
    { client: s3, stopOnSameToken: true },
    { Bucket: bucket, Prefix: 'users/' },
  )) {
    for (const { Key } of page.Contents ?? []) {
      if (Key && mediaKey.test(Key)) keys.add(Key)
    }
    if (page.IsTruncated && !page.NextContinuationToken) throw new Error('对象存储分页不完整')
  }
  return keys
}
async function reset() {
  await db.connect()
  const [{ name, role }] = (await db.query('SELECT current_database() AS name, current_user AS role')).rows
  if (name !== dbName || (staging && role !== 'bita_staging')) throw new Error('数据库校验失败')
  await db.query('BEGIN')
  await db.query("SET LOCAL lock_timeout = '5s'")
  const names = tables.map((t) => 'public.' + t).join(', ')
  if (action) await db.query('LOCK TABLE ' + names + ' IN ACCESS EXCLUSIVE MODE')
  const keys = await listMedia()
  for (const { object_key: key } of (await db.query('SELECT object_key FROM public.media_assets')).rows) {
    if (!mediaKey.test(key)) throw new Error('发现不符合业务图片路径的对象，已停止')
    keys.add(key)
  }
  const counts = {}
  for (const table of tables) counts[table] = (await db.query('SELECT count(*) FROM public.' + table)).rows[0].count
  const queued = await db.query('SELECT count(*) FROM pgboss.job WHERE name=ANY($1::text[])', [queues])
  console.log({ target, dbName, bucket, counts, queued: queued.rows[0].count, mediaKeys: keys.size })
  if (!action) {
    await db.query('ROLLBACK')
    console.log('预览结束，未删除')
    return
  }
  await db.query('DELETE FROM pgboss.job WHERE name=ANY($1::text[])', [queues])
  // No CASCADE: an unexpected foreign key must abort before media deletion.
  await db.query('TRUNCATE TABLE ' + names + ' RESTRICT')
  for (const Key of keys) await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key }))
  if ((await listMedia()).size) throw new Error('仍有业务图片，检查写入进程后重试')
  await db.query('COMMIT')
  console.log('业务数据清理完成，账户、登录会话、设备和同步序号保留')
}
try {
  await reset()
} catch (error) {
  console.error('清理未完成。图片删除无法回滚。', error.code ?? error.name, error.message)
  process.exitCode = 1
} finally {
  await db.end()
  s3.destroy()
}
