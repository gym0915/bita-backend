#!/usr/bin/env bash
# [INPUT]: 读取环境变量配置、外部命令（aws、node、sha256sum/shasum）及可选 ALERT_WEBHOOK_URL。
# [OUTPUT]: 提供结构化脱敏日志、SHA-256 校验、S3 兼容调用、告警发送与隔离目标防呆函数。
# [POS]: scripts/backup/ 全部备份与恢复演练脚本共享的基础库，不直接作为入口执行。
# [PROTOCOL]: Update this header on change, then check AGENTS.md

set -euo pipefail
umask 077

log_json() {
  local level="$1"
  local service="$2"
  local event="$3"
  local stage="${4:-}"
  local detail="${5:-}"
  LOG_LEVEL="$level" LOG_SERVICE="$service" LOG_EVENT="$event" LOG_STAGE="$stage" LOG_DETAIL="$detail" \
    node -e '
      const payload = {
        ts: new Date().toISOString(),
        level: process.env.LOG_LEVEL,
        service: process.env.LOG_SERVICE,
        event: process.env.LOG_EVENT,
      }
      if (process.env.LOG_STAGE) payload.stage = process.env.LOG_STAGE
      if (process.env.LOG_DETAIL) payload.detail = process.env.LOG_DETAIL
      process.stdout.write(`${JSON.stringify(payload)}\n`)
    '
}

require_cmd() {
  local cmd="$1"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    log_json "error" "backup-common" "missing_command" "$cmd" "未找到必需命令: ${cmd}"
    return 1
  fi
}

require_env() {
  local name="$1"
  if [[ -z "${!name:-}" ]]; then
    log_json "error" "backup-common" "missing_env" "$name" "缺少必需环境变量: ${name}"
    return 1
  fi
}

is_valid_env_name() {
  local env_name="$1"
  [[ "$env_name" =~ ^[a-z0-9][a-z0-9_-]{0,31}$ ]]
}

sha256_file() {
  local file_path="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file_path" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file_path" | awk '{print $1}'
  else
    require_cmd sha256sum
  fi
}

file_byte_size() {
  local file_path="$1"
  wc -c < "$file_path" | tr -d '[:space:]'
}

# 发送与 scripts/alert-probe.mjs 格式一致的脱敏 Webhook 告警（严禁携带密钥、连接串或签名 URL）。
send_backup_alert() {
  local key="$1"
  local severity="$2"
  local env_name="$3"
  local title="$4"
  local summary="$5"
  local status="${6:-firing}"

  ALERT_KEY="$key" \
  ALERT_SEVERITY="$severity" \
  ALERT_ENV="$env_name" \
  ALERT_TITLE="$title" \
  ALERT_SUMMARY="$summary" \
  ALERT_STATUS="$status" \
  ALERT_WEBHOOK_TARGET="${ALERT_WEBHOOK_URL:-}" \
    node -e '
      const ts = new Date().toISOString()
      const status = process.env.ALERT_STATUS || "firing"
      const tag = status === "resolved" ? "已恢复" : "告警触发"
      const alert = {
        ts,
        env: process.env.ALERT_ENV || "unknown",
        status,
        key: process.env.ALERT_KEY,
        severity: process.env.ALERT_SEVERITY || "P1",
        title: process.env.ALERT_TITLE,
        summary: process.env.ALERT_SUMMARY,
      }
      const webhookUrl = process.env.ALERT_WEBHOOK_TARGET
      if (!webhookUrl) {
        process.stdout.write(`${JSON.stringify({ ts, level: "warn", service: "backup-alert", event: "alert_dry_run", ...alert })}\n`)
        process.exit(0)
      }
      const text = `[${alert.severity}][${alert.env}][${tag}] ${alert.title}\n详情: ${alert.summary}\n时间: ${ts}`
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 5000)
      fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msg_type: "text", content: { text }, alert }),
        signal: controller.signal,
      })
        .then((res) => {
          clearTimeout(timer)
          if (!res.ok) {
            process.stderr.write(`${JSON.stringify({ ts, level: "error", service: "backup-alert", event: "alert_webhook_failed", status: res.status })}\n`)
          }
        })
        .catch(() => {
          clearTimeout(timer)
          process.stderr.write(`${JSON.stringify({ ts, level: "error", service: "backup-alert", event: "alert_webhook_failed", detail: "request_error" })}\n`)
        })
    '
}

# 统一封装 AWS CLI 对 S3 / 阿里云 OSS / SeaweedFS 的调用。
aws_s3_cmd() {
  local role="$1"
  shift
  local endpoint=""
  local region=""
  local key_id=""
  local secret_key=""
  local profile=""

  case "$role" in
    source)
      endpoint="${SOURCE_S3_ENDPOINT:-${BACKUP_S3_ENDPOINT:-}}"
      region="${SOURCE_S3_REGION:-${BACKUP_S3_REGION:-cn-shanghai}}"
      key_id="${SOURCE_AWS_ACCESS_KEY_ID:-${BACKUP_AWS_ACCESS_KEY_ID:-}}"
      secret_key="${SOURCE_AWS_SECRET_ACCESS_KEY:-${BACKUP_AWS_SECRET_ACCESS_KEY:-}}"
      profile="${SOURCE_AWS_PROFILE:-${BACKUP_AWS_PROFILE:-}}"
      ;;
    backup)
      endpoint="${BACKUP_S3_ENDPOINT:-}"
      region="${BACKUP_S3_REGION:-cn-shanghai}"
      key_id="${BACKUP_AWS_ACCESS_KEY_ID:-}"
      secret_key="${BACKUP_AWS_SECRET_ACCESS_KEY:-}"
      profile="${BACKUP_AWS_PROFILE:-}"
      ;;
    restore)
      endpoint="${RESTORE_S3_ENDPOINT:-${BACKUP_S3_ENDPOINT:-}}"
      region="${RESTORE_S3_REGION:-${BACKUP_S3_REGION:-cn-shanghai}}"
      key_id="${RESTORE_AWS_ACCESS_KEY_ID:-${BACKUP_AWS_ACCESS_KEY_ID:-}}"
      secret_key="${RESTORE_AWS_SECRET_ACCESS_KEY:-${BACKUP_AWS_SECRET_ACCESS_KEY:-}}"
      profile="${RESTORE_AWS_PROFILE:-${BACKUP_AWS_PROFILE:-}}"
      ;;
    *)
      log_json "error" "backup-common" "invalid_s3_role" "$role" "未知存储角色"
      return 1
      ;;
  esac

  local args=()
  if [[ -n "$endpoint" ]]; then
    args+=(--endpoint-url "$endpoint")
  fi
  if [[ -n "$region" ]]; then
    args+=(--region "$region")
  fi
  if [[ -n "$profile" ]]; then
    args+=(--profile "$profile")
  fi

  # 阿里云 OSS 强制要求 virtual-hosted-style；aws-cli v2 在传入自定义 --endpoint-url 时默认会退回 path-style，
  # 这里自动通过临时 AWS_CONFIG_FILE 显式声明 addressing_style = virtual（也可通过 S3_ADDRESSING_STYLE 覆盖）。
  local addressing_style="${S3_ADDRESSING_STYLE:-}"
  if [[ -z "$addressing_style" && "$endpoint" == *".aliyuncs.com"* ]]; then
    addressing_style="virtual"
  fi

  local aws_config_file="${AWS_CONFIG_FILE:-}"
  local tmp_aws_config=""
  if [[ -n "$addressing_style" && -z "$aws_config_file" ]]; then
    tmp_aws_config="$(mktemp "${TMPDIR:-/tmp}/bita-aws-config.XXXXXX")"
    chmod 600 "$tmp_aws_config"
    if [[ -n "$profile" ]]; then
      printf '[profile %s]\ns3 =\n  addressing_style = %s\n' "$profile" "$addressing_style" > "$tmp_aws_config"
    else
      printf '[default]\ns3 =\n  addressing_style = %s\n' "$addressing_style" > "$tmp_aws_config"
    fi
    aws_config_file="$tmp_aws_config"
  fi

  # 与 src/lib/object-storage.ts 保持一致，避免 aws-cli v2 对 OSS/SeaweedFS 默认附加不兼容校验头。
  local cmd_status=0
  AWS_CONFIG_FILE="$aws_config_file" \
  AWS_REQUEST_CHECKSUM_CALCULATION="${AWS_REQUEST_CHECKSUM_CALCULATION:-when_required}" \
  AWS_RESPONSE_CHECKSUM_VALIDATION="${AWS_RESPONSE_CHECKSUM_VALIDATION:-when_required}" \
  AWS_ACCESS_KEY_ID="${key_id:-${AWS_ACCESS_KEY_ID:-}}" \
  AWS_SECRET_ACCESS_KEY="${secret_key:-${AWS_SECRET_ACCESS_KEY:-}}" \
    aws "${args[@]}" "$@" || cmd_status=$?

  if [[ -n "$tmp_aws_config" ]]; then
    rm -f "$tmp_aws_config"
  fi
  return "$cmd_status"
}

# 防呆检查：拒绝任何真实环境数据库名，强制要求隔离库名以 restore_test 结尾。
assert_restore_test_db() {
  local db_name="$1"
  local normalized
  normalized="$(printf '%s' "$db_name" | tr '[:upper:]' '[:lower:]')"

  case "$normalized" in
    bita_dev|bita_staging|bita_prod|postgres|template0|template1|"")
      log_json "error" "restore-guard" "forbidden_db_name" "$db_name" "拒绝在受保护数据库上执行恢复演练"
      return 1
      ;;
  esac

  if [[ ! "$db_name" =~ ^[a-zA-Z0-9_]*restore_test$ ]]; then
    log_json "error" "restore-guard" "invalid_restore_db_name" "$db_name" "隔离数据库名必须以 restore_test 结尾（如 bita_restore_test）"
    return 1
  fi
}

# 防呆检查：拒绝生产/预发/备份桶，强制要求隔离桶名包含 restore-test。
assert_restore_test_bucket() {
  local bucket_name="$1"
  local normalized
  normalized="$(printf '%s' "$bucket_name" | tr '[:upper:]' '[:lower:]')"

  case "$normalized" in
    bita-media-prod|bita-media-staging|bita-backup|bita-backup-*|"")
      log_json "error" "restore-guard" "forbidden_bucket_name" "$bucket_name" "拒绝向受保护存储桶写入恢复演练文件"
      return 1
      ;;
  esac

  if [[ "$normalized" != *restore-test* ]]; then
    log_json "error" "restore-guard" "invalid_restore_bucket_name" "$bucket_name" "隔离存储桶名必须包含 restore-test（如 bita-restore-test）"
    return 1
  fi
}
