#!/usr/bin/env bash
# [INPUT]: 必须显式传入隔离目标 RESTORE_DB_NAME（*_restore_test）、RESTORE_BUCKET（含 restore-test）与离线私钥路径 BACKUP_AGE_IDENTITY_FILE。
# [OUTPUT]: 拉取最新（或指定）加密备份、校验 SHA-256、解密恢复至隔离数据库与隔离桶，并校验核心表行数与图片字节数/文件头。
# [POS]: 备份可恢复性的唯一验收脚本，内置防呆检查防止误伤开发/预发/生产环境。
# [PROTOCOL]: Update this header on change, then check AGENTS.md

set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./common.sh
source "${SCRIPT_DIR}/common.sh"

SERVICE="restore-verify"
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
  log_json "error" "$SERVICE" "restore_verify_failed" "$STAGE" "exit_code=${exit_code}"
  send_backup_alert \
    "restore_verify_failed" \
    "P1" \
    "$ENV_NAME" \
    "隔离恢复演练失败" \
    "阶段 ${STAGE} 执行失败（exit_code=${exit_code}），请核查备份完整性与隔离环境配置" \
    "firing"
  cleanup
  exit "$exit_code"
}

trap on_error ERR
trap cleanup EXIT

now_ms() {
  node -e 'process.stdout.write(String(Date.now()))'
}

psql_exec() {
  local sql="$1"
  if [[ -n "${PG_RESTORE_DOCKER_CONTAINER:-}" ]]; then
    local pg_user="${RESTORE_DB_USER:-postgres}"
    local docker_env=()
    if [[ -n "${RESTORE_DB_PASSWORD:-}" ]]; then
      docker_env+=(-e "PGPASSWORD=${RESTORE_DB_PASSWORD}")
    fi
    docker exec "${docker_env[@]}" "$PG_RESTORE_DOCKER_CONTAINER" \
      psql -v ON_ERROR_STOP=1 -At -U "$pg_user" -d "$RESTORE_DB_NAME" -c "$sql"
  else
    require_cmd psql
    psql -v ON_ERROR_STOP=1 -At --dbname="$RESTORE_DATABASE_URL" -c "$sql"
  fi
}

pg_restore_exec() {
  local dump_file="$1"
  if [[ -n "${PG_RESTORE_DOCKER_CONTAINER:-}" ]]; then
    local pg_user="${RESTORE_DB_USER:-postgres}"
    local docker_env=()
    if [[ -n "${RESTORE_DB_PASSWORD:-}" ]]; then
      docker_env+=(-e "PGPASSWORD=${RESTORE_DB_PASSWORD}")
    fi
    docker exec -i "${docker_env[@]}" "$PG_RESTORE_DOCKER_CONTAINER" \
      pg_restore \
      --clean \
      --if-exists \
      --no-owner \
      --no-privileges \
      -U "$pg_user" \
      -d "$RESTORE_DB_NAME" < "$dump_file"
  else
    require_cmd pg_restore
    pg_restore \
      --clean \
      --if-exists \
      --no-owner \
      --no-privileges \
      --dbname="$RESTORE_DATABASE_URL" \
      "$dump_file"
  fi
}

verify_image_header_and_size() {
  local file_path="$1"
  local expected_size="$2"
  local mime_type="$3"
  node -e '
    const fs = require("node:fs")
    const [filePath, expectedSizeRaw, mimeType] = process.argv.slice(1)
    const expectedSize = Number(expectedSizeRaw)
    const bytes = fs.readFileSync(filePath)
    if (bytes.length !== expectedSize) {
      process.stderr.write(`size_mismatch expected=${expectedSize} actual=${bytes.length}\n`)
      process.exit(1)
    }
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const jpegSig = Buffer.from([0xff, 0xd8, 0xff])
    const heicBrands = new Set(["heic", "heix", "heim", "heis"])
    let ok = false
    if (mimeType === "image/png") {
      ok = bytes.subarray(0, pngSig.length).equals(pngSig)
    } else if (mimeType === "image/jpeg") {
      ok = bytes.subarray(0, jpegSig.length).equals(jpegSig)
    } else if (mimeType === "image/webp") {
      ok = bytes.length >= 20 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP"
    } else if (mimeType === "image/heic") {
      if (bytes.length >= 16 && bytes.toString("latin1", 4, 8) === "ftyp") {
        const size = bytes.readUInt32BE(0)
        const headerSize = size === 1 ? 16 : 8
        const boxSize = size === 1 ? Number(bytes.readBigUInt64BE(8)) : size
        if (boxSize >= headerSize + 8 && boxSize <= bytes.length) {
          ok = heicBrands.has(bytes.toString("latin1", headerSize, headerSize + 4))
          for (let offset = headerSize + 8; !ok && offset < boxSize; offset += 4) {
            if (heicBrands.has(bytes.toString("latin1", offset, offset + 4))) ok = true
          }
        }
      }
    }
    if (!ok) {
      process.stderr.write(`header_mismatch mime=${mimeType}\n`)
      process.exit(1)
    }
  ' "$file_path" "$expected_size" "$mime_type"
}

find_latest_db_backup_key() {
  local bucket="$1"
  local prefix="db/${ENV_NAME}/daily/"
  local ls_output=""
  # 使用 aws s3 ls 替代 s3api list-objects-v2，规避 Ubuntu 26.04（Python 3.14 + awscli 2.31）的 argparse 崩溃。
  ls_output="$(aws_s3_cmd backup s3 ls "s3://${bucket}/${prefix}" --recursive || true)"
  LS_OUTPUT="$ls_output" node -e '
    const archives = []
    for (const raw of (process.env.LS_OUTPUT || "").split("\n")) {
      const match = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s+\d+\s+(.+)$/.exec(raw.trim())
      if (!match || !match[3].endsWith(".dump.age")) continue
      archives.push({ key: match[3], ts: Date.parse(`${match[1]}T${match[2]}`) || 0 })
    }
    archives.sort((a, b) => b.ts - a.ts)
    if (archives.length > 0) process.stdout.write(archives[0].key)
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

  require_env RESTORE_DB_NAME
  assert_restore_test_db "$RESTORE_DB_NAME"

  if [[ "${SKIP_MEDIA_RESTORE:-0}" != "1" ]]; then
    require_env RESTORE_BUCKET
    assert_restore_test_bucket "$RESTORE_BUCKET"
  fi

  require_cmd node
  require_cmd age
  require_env BACKUP_AGE_IDENTITY_FILE
  if [[ ! -r "$BACKUP_AGE_IDENTITY_FILE" ]]; then
    log_json "error" "$SERVICE" "unreadable_identity_file" "$STAGE" "无法读取私钥文件"
    return 1
  fi

  if [[ -n "${PG_RESTORE_DOCKER_CONTAINER:-}" ]]; then
    require_cmd docker
  else
    require_env RESTORE_DATABASE_URL
  fi

  STAGE="prepare_workdir"
  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/bita-restore-verify.XXXXXX")"
  chmod 700 "$WORK_DIR"

  local encrypted_file="${WORK_DIR}/backup.dump.age"
  local checksum_file="${WORK_DIR}/backup.dump.age.sha256"
  local decrypted_file="${WORK_DIR}/backup.dump"

  STAGE="fetch_backup"
  if [[ -n "${BACKUP_DB_LOCAL_FILE:-}" ]]; then
    require_env BACKUP_DB_LOCAL_SHA256
    cp "$BACKUP_DB_LOCAL_FILE" "$encrypted_file"
    cp "$BACKUP_DB_LOCAL_SHA256" "$checksum_file"
  else
    require_cmd aws
    require_env BACKUP_BUCKET
    local archive_key="${BACKUP_DB_KEY:-}"
    if [[ -z "$archive_key" ]]; then
      archive_key="$(find_latest_db_backup_key "$BACKUP_BUCKET")"
    fi
    if [[ -z "$archive_key" ]]; then
      log_json "error" "$SERVICE" "no_backup_found" "$STAGE" "未找到可用的 .dump.age 备份文件"
      return 1
    fi
    aws_s3_cmd backup s3 cp --only-show-errors "s3://${BACKUP_BUCKET}/${archive_key}" "$encrypted_file"
    aws_s3_cmd backup s3 cp --only-show-errors "s3://${BACKUP_BUCKET}/${archive_key}.sha256" "$checksum_file"
  fi

  STAGE="checksum_verify"
  local expected_sha actual_sha
  expected_sha="$(awk '{print $1}' "$checksum_file" | head -n 1)"
  actual_sha="$(sha256_file "$encrypted_file")"
  if [[ -z "$expected_sha" || "$expected_sha" != "$actual_sha" ]]; then
    log_json "error" "$SERVICE" "checksum_mismatch" "$STAGE" "SHA-256 校验失败，终止解密与恢复"
    return 1
  fi

  STAGE="decrypt"
  age -d -i "$BACKUP_AGE_IDENTITY_FILE" -o "$decrypted_file" "$encrypted_file"

  STAGE="restore_database"
  pg_restore_exec "$decrypted_file"

  STAGE="verify_table_counts"
  local counts_line
  counts_line="$(psql_exec "
    SELECT json_build_object(
      'users', (SELECT count(*) FROM public.users),
      'recipes', (SELECT count(*) FROM public.recipes),
      'meals', (SELECT count(*) FROM public.meals),
      'media_assets', (SELECT count(*) FROM public.media_assets),
      'media_references', (SELECT count(*) FROM public.media_references)
    );
  ")"
  log_json "info" "$SERVICE" "db_counts_verified" "$STAGE" "$counts_line"

  local media_checked=0
  if [[ "${SKIP_MEDIA_RESTORE:-0}" != "1" ]]; then
    STAGE="restore_media"
    require_cmd aws
    require_env BACKUP_BUCKET

    local temp_media_dir="${WORK_DIR}/media-restore"
    mkdir -p "$temp_media_dir"
    if [[ "${RESTORE_S3_ENDPOINT:-${BACKUP_S3_ENDPOINT:-}}" == "${BACKUP_S3_ENDPOINT:-}" \
      && -z "${RESTORE_AWS_ACCESS_KEY_ID:-}" \
      && -z "${RESTORE_AWS_PROFILE:-}" ]]; then
      aws_s3_cmd backup s3 sync --only-show-errors \
        "s3://${BACKUP_BUCKET}/media/${ENV_NAME}/users/" \
        "s3://${RESTORE_BUCKET}/users/"
    else
      aws_s3_cmd backup s3 sync --only-show-errors \
        "s3://${BACKUP_BUCKET}/media/${ENV_NAME}/users/" \
        "$temp_media_dir"
      aws_s3_cmd restore s3 sync --only-show-errors \
        "$temp_media_dir" \
        "s3://${RESTORE_BUCKET}/users/"
    fi

    STAGE="verify_media_samples"
    local sample_limit="${VERIFY_SAMPLE_LIMIT:-5}"
    if [[ ! "$sample_limit" =~ ^[0-9]+$ ]]; then
      log_json "error" "$SERVICE" "invalid_sample_limit" "$STAGE" "VERIFY_SAMPLE_LIMIT 必须为非负整数"
      return 1
    fi
    local samples
    samples="$(psql_exec "
      SELECT object_key || '|' || byte_size || '|' || mime_type
      FROM public.media_assets
      WHERE status = 'ready' AND deleted_at IS NULL
      ORDER BY created_at DESC
      LIMIT ${sample_limit};
    ")"

    if [[ -n "$samples" ]]; then
      while IFS='|' read -r object_key expected_size mime_type; do
        [[ -z "$object_key" ]] && continue
        local sample_file="${WORK_DIR}/sample-${media_checked}"
        aws_s3_cmd restore s3 cp --only-show-errors "s3://${RESTORE_BUCKET}/${object_key}" "$sample_file"
        verify_image_header_and_size "$sample_file" "$expected_size" "$mime_type"
        rm -f "$sample_file"
        media_checked=$((media_checked + 1))
      done <<< "$samples"
    fi
  fi

  local duration_ms
  duration_ms=$(( $(now_ms) - start_ms ))
  log_json "info" "$SERVICE" "restore_verify_succeeded" "done" \
    "env=${ENV_NAME} db=${RESTORE_DB_NAME} media_samples_verified=${media_checked} duration_ms=${duration_ms}"
}

main "$@"
