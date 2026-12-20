#!/usr/bin/env bash
# [INPUT]: 读取 BACKUP_ENV、BACKUP_BUCKET、BACKUP_AGE_PUBLIC_KEY、数据库连接参数（PG_DUMP_DOCKER_CONTAINER 或 DATABASE_URL/PGHOST）及可选 ALERT_WEBHOOK_URL。
# [OUTPUT]: 执行 PostgreSQL 逻辑备份（排除 pgboss 运行态表）、age 公钥加密、SHA-256 校验、上传至日备/周备前缀并清理超期旧备份。
# [POS]: 每日定时备份任务数据库入口，仅依赖 age 公钥，服务器上无需存放解密私钥。
# [PROTOCOL]: Update this header on change, then check AGENTS.md

set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./common.sh
source "${SCRIPT_DIR}/common.sh"

SERVICE="backup-db"
STAGE="init"
ENV_NAME="${BACKUP_ENV:-staging}"
WORK_DIR=""
START_MS=""
ERROR_HANDLED=0

cleanup() {
  if [[ -n "$WORK_DIR" && -d "$WORK_DIR" ]]; then
    rm -rf "$WORK_DIR"
  fi
}

on_error() {
  local exit_code="$?"
  if [[ "$ERROR_HANDLED" -eq 1 ]]; then
    exit "$exit_code"
  fi
  ERROR_HANDLED=1
  trap - ERR
  log_json "error" "$SERVICE" "backup_db_failed" "$STAGE" "exit_code=${exit_code}"
  send_backup_alert \
    "backup_db_failed" \
    "P1" \
    "$ENV_NAME" \
    "PostgreSQL 加密备份失败" \
    "阶段 ${STAGE} 执行失败（exit_code=${exit_code}），请检查服务器定时备份日志" \
    "firing"
  cleanup
  exit "$exit_code"
}

trap on_error ERR
trap cleanup EXIT

now_ms() {
  node -e 'process.stdout.write(String(Date.now()))'
}

dump_and_encrypt() {
  local out_file="$1"
  local pubkey="$2"

  if [[ -n "${PG_DUMP_DOCKER_CONTAINER:-}" ]]; then
    require_cmd docker
    local pg_user="${PG_DUMP_USER:-postgres}"
    local pg_db="${PG_DUMP_DB:-bita_staging}"
    local docker_env=()
    if [[ -n "${PG_DUMP_PASSWORD:-}" ]]; then
      docker_env+=(-e "PGPASSWORD=${PG_DUMP_PASSWORD}")
    fi
    docker exec "${docker_env[@]}" "$PG_DUMP_DOCKER_CONTAINER" \
      pg_dump \
      --format=custom \
      --no-owner \
      --no-privileges \
      --exclude-schema=pgboss \
      -U "$pg_user" \
      -d "$pg_db" \
      | age -r "$pubkey" -o "$out_file"
  else
    require_cmd pg_dump
    local pg_args=(--format=custom --no-owner --no-privileges --exclude-schema=pgboss)
    if [[ -n "${BACKUP_DATABASE_URL:-}" ]]; then
      pg_args+=(--dbname="$BACKUP_DATABASE_URL")
    elif [[ -n "${DATABASE_URL:-}" ]]; then
      pg_args+=(--dbname="$DATABASE_URL")
    fi
    pg_dump "${pg_args[@]}" | age -r "$pubkey" -o "$out_file"
  fi
}

prune_expired_prefix() {
  local bucket="$1"
  local prefix="$2"
  local retention_days="$3"
  local ls_output=""
  # 使用 aws s3 ls 替代 s3api list-objects-v2，规避 Ubuntu 26.04（Python 3.14 + awscli 2.31）的 argparse 帮助字符串崩溃。
  ls_output="$(aws_s3_cmd backup s3 ls "s3://${bucket}/${prefix}" --recursive || true)"

  if [[ -z "$ls_output" ]]; then
    return 0
  fi

  local expired_keys
  expired_keys="$(
    LS_OUTPUT="$ls_output" RETENTION_DAYS="$retention_days" node -e '
      const lines = (process.env.LS_OUTPUT || "").split("\n")
      const days = Number(process.env.RETENTION_DAYS || "7")
      const cutoff = Date.now() - days * 86_400_000
      for (const raw of lines) {
        const match = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s+\d+\s+(.+)$/.exec(raw.trim())
        if (!match) continue
        const modifiedMs = Date.parse(`${match[1]}T${match[2]}`)
        if (Number.isFinite(modifiedMs) && modifiedMs < cutoff) {
          process.stdout.write(`${match[3]}\n`)
        }
      }
    '
  )"

  if [[ -z "$expired_keys" ]]; then
    return 0
  fi

  local deleted_count=0
  while IFS= read -r key; do
    [[ -z "$key" ]] && continue
    aws_s3_cmd backup s3 rm --only-show-errors "s3://${bucket}/${key}" >/dev/null
    deleted_count=$((deleted_count + 1))
  done <<< "$expired_keys"

  log_json "info" "$SERVICE" "retention_pruned" "$prefix" "deleted=${deleted_count} retention_days=${retention_days}"
}

main() {
  START_MS="$(now_ms)"
  STAGE="validate_config"

  if ! is_valid_env_name "$ENV_NAME"; then
    log_json "error" "$SERVICE" "invalid_env_name" "$STAGE" "BACKUP_ENV=${ENV_NAME} 不合法"
    return 1
  fi

  require_cmd age
  require_cmd node
  require_cmd aws
  require_env BACKUP_BUCKET
  require_env BACKUP_AGE_PUBLIC_KEY

  if [[ ! "$BACKUP_AGE_PUBLIC_KEY" =~ ^age1[0-9a-z]+$ ]]; then
    log_json "error" "$SERVICE" "invalid_age_public_key" "$STAGE" "BACKUP_AGE_PUBLIC_KEY 必须是以 age1 开头的公钥"
    return 1
  fi

  local daily_retention_days="${DAILY_RETENTION_DAYS:-7}"
  local weekly_retention_days="${WEEKLY_RETENTION_DAYS:-28}"
  if [[ ! "$daily_retention_days" =~ ^[0-9]+$ || ! "$weekly_retention_days" =~ ^[0-9]+$ ]]; then
    log_json "error" "$SERVICE" "invalid_retention_days" "$STAGE" "保留天数必须为正整数"
    return 1
  fi

  STAGE="prepare_workdir"
  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/bita-db-backup.XXXXXX")"
  chmod 700 "$WORK_DIR"

  local timestamp
  timestamp="$(date -u +%Y%m%d-%H%M%S)"
  local archive_name="bita-db-${ENV_NAME}-${timestamp}.dump.age"
  local checksum_name="${archive_name}.sha256"
  local archive_path="${WORK_DIR}/${archive_name}"
  local checksum_path="${WORK_DIR}/${checksum_name}"

  STAGE="pg_dump_and_encrypt"
  log_json "info" "$SERVICE" "backup_started" "$STAGE" "env=${ENV_NAME}"
  dump_and_encrypt "$archive_path" "$BACKUP_AGE_PUBLIC_KEY"

  STAGE="checksum_verify"
  local archive_size
  archive_size="$(file_byte_size "$archive_path")"
  if [[ "$archive_size" -le 0 ]]; then
    log_json "error" "$SERVICE" "empty_archive" "$STAGE" "加密备份文件大小为 0"
    return 1
  fi

  local archive_sha256
  archive_sha256="$(sha256_file "$archive_path")"
  printf '%s  %s\n' "$archive_sha256" "$archive_name" > "$checksum_path"

  STAGE="upload_daily"
  local daily_prefix="db/${ENV_NAME}/daily/"
  local daily_archive_key="${daily_prefix}${archive_name}"
  local daily_checksum_key="${daily_prefix}${checksum_name}"

  aws_s3_cmd backup s3 cp --only-show-errors "$archive_path" "s3://${BACKUP_BUCKET}/${daily_archive_key}"
  aws_s3_cmd backup s3 cp --only-show-errors "$checksum_path" "s3://${BACKUP_BUCKET}/${daily_checksum_key}"

  STAGE="verify_uploaded_object"
  local remote_size
  remote_size="$(aws_s3_cmd backup s3api head-object --bucket "$BACKUP_BUCKET" --key "$daily_archive_key" --query ContentLength --output text)"
  if [[ "$remote_size" != "$archive_size" ]]; then
    log_json "error" "$SERVICE" "upload_size_mismatch" "$STAGE" "local=${archive_size} remote=${remote_size}"
    return 1
  fi

  local day_of_week
  day_of_week="$(date -u +%u)"
  local weekly_archived="false"
  if [[ "$day_of_week" == "7" || "${BACKUP_FORCE_WEEKLY:-0}" == "1" ]]; then
    STAGE="upload_weekly"
    local weekly_prefix="db/${ENV_NAME}/weekly/"
    aws_s3_cmd backup s3 cp --only-show-errors "$archive_path" "s3://${BACKUP_BUCKET}/${weekly_prefix}${archive_name}"
    aws_s3_cmd backup s3 cp --only-show-errors "$checksum_path" "s3://${BACKUP_BUCKET}/${weekly_prefix}${checksum_name}"
    weekly_archived="true"
  fi

  STAGE="prune_retention"
  prune_expired_prefix "$BACKUP_BUCKET" "db/${ENV_NAME}/daily/" "$daily_retention_days"
  prune_expired_prefix "$BACKUP_BUCKET" "db/${ENV_NAME}/weekly/" "$weekly_retention_days"

  local duration_ms
  duration_ms=$(( $(now_ms) - START_MS ))
  log_json "info" "$SERVICE" "backup_succeeded" "done" \
    "env=${ENV_NAME} archive=${archive_name} bytes=${archive_size} weekly=${weekly_archived} duration_ms=${duration_ms}"
}

main "$@"
