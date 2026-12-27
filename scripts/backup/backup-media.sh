#!/usr/bin/env bash
# [INPUT]: 读取 BACKUP_ENV、SOURCE_BUCKET、BACKUP_BUCKET 及可选源/备份存储 Endpoint 与凭证。
# [OUTPUT]: 将源桶 users/ 增量同步至备份桶 media/<env>/users/（严禁使用 --delete），并上传 manifest.json 对账清单。
# [POS]: 每日定时备份任务对象存储入口，与 backup-db.sh 成对保护用户数据。
# [PROTOCOL]: Update this header on change, then check AGENTS.md

set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./common.sh
source "${SCRIPT_DIR}/common.sh"

SERVICE="backup-media"
STAGE="init"
ENV_NAME="${BACKUP_ENV:-staging}"
WORK_DIR=""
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
  log_json "error" "$SERVICE" "backup_media_failed" "$STAGE" "exit_code=${exit_code}"
  send_backup_alert \
    "backup_media_failed" \
    "P1" \
    "$ENV_NAME" \
    "对象存储图片备份失败" \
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

sync_users_prefix_no_delete() {
  local source_bucket="$1"
  local backup_bucket="$2"
  local env_name="$3"
  local dest_prefix="media/${env_name}/users/"
  local temp_sync_dir="${WORK_DIR}/media-sync"
  mkdir -p "$temp_sync_dir"
  chmod 700 "$temp_sync_dir"

  # 当源桶与备份桶位于同一 Endpoint 且使用同一份最小权限凭证时，可直接服务端同步；
  # 否则经本地临时目录中转（始终不带 --delete，防止误删传播到备份桶）。
  if [[ "${SOURCE_S3_ENDPOINT:-${BACKUP_S3_ENDPOINT:-}}" == "${BACKUP_S3_ENDPOINT:-}" \
    && -z "${SOURCE_AWS_ACCESS_KEY_ID:-}" \
    && -z "${SOURCE_AWS_PROFILE:-}" ]]; then
    aws_s3_cmd backup s3 sync \
      --only-show-errors \
      "s3://${source_bucket}/users/" \
      "s3://${backup_bucket}/${dest_prefix}"
  else
    aws_s3_cmd source s3 sync \
      --only-show-errors \
      "s3://${source_bucket}/users/" \
      "$temp_sync_dir"
    aws_s3_cmd backup s3 sync \
      --only-show-errors \
      "$temp_sync_dir" \
      "s3://${backup_bucket}/${dest_prefix}"
  fi
}

summarize_prefix_json() {
  local role="$1"
  local bucket="$2"
  local prefix="$3"
  local ls_output=""
  # 使用 aws s3 ls 替代 s3api list-objects-v2，规避 Ubuntu 26.04（Python 3.14 + awscli 2.31）的 argparse 崩溃。
  ls_output="$(aws_s3_cmd "$role" s3 ls "s3://${bucket}/${prefix}" --recursive || true)"
  LS_OUTPUT="$ls_output" node -e '
    const lines = (process.env.LS_OUTPUT || "").split("\n")
    let count = 0
    let totalBytes = 0
    for (const raw of lines) {
      const match = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\s+(\d+)\s+(.+)$/.exec(raw.trim())
      if (!match) continue
      const key = match[2]
      if (!key || key.endsWith("/")) continue
      count += 1
      totalBytes += Number(match[1] || 0)
    }
    process.stdout.write(JSON.stringify({ objectCount: count, totalBytes }))
  '
}

main() {
  local start_ms
  start_ms="$(now_ms)"
  STAGE="validate_config"

  if ! is_valid_env_name "$ENV_NAME"; then
    log_json "error" "$SERVICE" "invalid_env_name" "$STAGE" "BACKUP_ENV=${ENV_NAME} 不合法"
    return 1
  fi

  require_cmd aws
  require_cmd node
  require_env SOURCE_BUCKET
  require_env BACKUP_BUCKET

  if [[ "$SOURCE_BUCKET" == "$BACKUP_BUCKET" ]]; then
    log_json "error" "$SERVICE" "same_source_and_backup_bucket" "$STAGE" "源桶与备份桶必须隔离"
    return 1
  fi

  STAGE="prepare_workdir"
  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/bita-media-backup.XXXXXX")"
  chmod 700 "$WORK_DIR"

  STAGE="sync_media"
  log_json "info" "$SERVICE" "media_backup_started" "$STAGE" "env=${ENV_NAME} source=${SOURCE_BUCKET} backup=${BACKUP_BUCKET}"
  sync_users_prefix_no_delete "$SOURCE_BUCKET" "$BACKUP_BUCKET" "$ENV_NAME"

  STAGE="build_manifest"
  local dest_prefix="media/${ENV_NAME}/users/"
  local summary_json
  summary_json="$(summarize_prefix_json backup "$BACKUP_BUCKET" "$dest_prefix")"
  local duration_ms
  duration_ms=$(( $(now_ms) - start_ms ))
  local timestamp
  timestamp="$(date -u +%Y%m%d-%H%M%S)"
  local manifest_path="${WORK_DIR}/manifest.json"

  ENV_NAME="$ENV_NAME" \
  SOURCE_BUCKET="$SOURCE_BUCKET" \
  BACKUP_BUCKET="$BACKUP_BUCKET" \
  DEST_PREFIX="$dest_prefix" \
  SUMMARY_JSON="$summary_json" \
  DURATION_MS="$duration_ms" \
    node -e '
      const fs = require("node:fs")
      const summary = JSON.parse(process.env.SUMMARY_JSON)
      const manifest = {
        ts: new Date().toISOString(),
        env: process.env.ENV_NAME,
        sourceBucket: process.env.SOURCE_BUCKET,
        backupBucket: process.env.BACKUP_BUCKET,
        backupPrefix: process.env.DEST_PREFIX,
        deletePropagationDisabled: true,
        objectCount: summary.objectCount,
        totalBytes: summary.totalBytes,
        durationMs: Number(process.env.DURATION_MS || "0"),
      }
      fs.writeFileSync(process.argv[1], `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
    ' "$manifest_path"

  STAGE="upload_manifest"
  aws_s3_cmd backup s3 cp --only-show-errors \
    "$manifest_path" \
    "s3://${BACKUP_BUCKET}/media/${ENV_NAME}/manifests/latest.json"
  aws_s3_cmd backup s3 cp --only-show-errors \
    "$manifest_path" \
    "s3://${BACKUP_BUCKET}/media/${ENV_NAME}/manifests/${timestamp}.json"

  log_json "info" "$SERVICE" "media_backup_succeeded" "done" \
    "env=${ENV_NAME} duration_ms=${duration_ms} summary=${summary_json}"
}

main "$@"
