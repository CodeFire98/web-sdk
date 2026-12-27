#!/usr/bin/env bash
# Publishes a Web SDK release to Azure Blob, served by Front Door at cdn.linkrunner.io (LIN-5772).
# Called by .github/workflows/deploy-cdn.yml (job deploy-azure). Tests: test/azure-cdn/.
#
#   azure-cdn-publish.sh versioned <version> <dist-dir>
#       Write-once upload of web/v<version>/lr.js and lr.min.js. An existing blob with the same
#       bytes only gets its headers re-set; different bytes are refused.
#   azure-cdn-publish.sh candidate <version> <dist-dir>
#       Uploads only web/candidates/<run-id>-<attempt>/lr.js for the live smoke test.
#   azure-cdn-publish.sh rollback <failed-version> -
#       Restores the saved bytes and cache controls, conditional on the current alias.
#       If it stops partway through, rerun the same command to finish restoring the pair.
#   azure-cdn-publish.sh alias <version> <dist-dir>
#       Moves web/v1/lr.js and web/v1/lr.min.js to <version>, never backward. Both hold the
#       minified build; the readable one stays at web/v<version>/lr.js:
#       - The current alias's SDK version is read from its bytes (the _version the build embeds).
#         A newer alias is left alone (a retried older run is a no-op). The same version with the
#         same bytes is a no-op; the same version with different bytes is an error.
#       - Every write is conditional on the ETag that was read (If-Match, or If-None-Match: * when
#         the alias does not exist yet). If another run wrote in between, the alias is read again
#         and the decision is made again.
#       - Both rollback copies are stored before either alias is written.
#       - If the second alias fails after the first was written, the first goes back to the bytes
#         it had, but only If-Match the ETag our own write returned. If someone wrote after us,
#         their (newer) write is kept.
#
# Environment:
#   AZ_CONTAINER                     container (lr-prod-cdn-linkrunner-io)
#   AZ_ACCOUNT                       storage account (lrprodpublic), signed in with az login (Entra)
#   AZURE_STORAGE_CONNECTION_STRING  used instead of Entra when set (tests against Azurite)
#   AZ_CDN_TEST_READ_HOOK            tests only: run as `$AZ_CDN_TEST_READ_HOOK <blob>` before each
#                                    read; a non-zero exit counts as a storage error on that read
#   AZ_CDN_TEST_HOOK                 tests only: run as `$AZ_CDN_TEST_HOOK before_write <blob>`
#                                    before each write; a non-zero exit counts as a failed write
set -Eeuo pipefail

die() {
  echo "::error::$*" >&2
  exit 1
}

usage() {
  echo "usage: $0 versioned|candidate|alias|rollback <version> <dist-dir>" >&2
  exit 2
}

[[ $# -eq 3 ]] || usage
CMD="$1"
VERSION="$2"
DIST="$3"
[[ "$CMD" =~ ^(versioned|candidate|alias|rollback)$ ]] || usage
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "version must be x.y.z, got '$VERSION'"
: "${AZ_CONTAINER:?AZ_CONTAINER is required}"

if [[ -n "${AZURE_STORAGE_CONNECTION_STRING:-}" ]]; then
  AUTH=(--connection-string "$AZURE_STORAGE_CONNECTION_STRING")
else
  : "${AZ_ACCOUNT:?AZ_ACCOUNT is required}"
  AUTH=(--auth-mode login --account-name "$AZ_ACCOUNT")
fi

MAX_ATTEMPTS=5
FILES=(lr.js lr.min.js)
CONTENT_TYPE="application/javascript"
CACHE_IMMUTABLE="public,max-age=31536000,immutable"
# Browsers revalidate on each page load. Front Door can cache each copy for 60 seconds.
CACHE_ALIAS="public,max-age=0,s-maxage=60,must-revalidate"
ALIAS_BUILD=lr.min.js

WORK="$(mktemp -d)"
# An early promotion exit attempts to undo its own writes. The subshell keeps a
# storage error during recovery from skipping cleanup.
ALIAS_STATE=idle # idle | writing | complete | rolled-back
on_exit() {
  local rc=$?
  if [[ "$ALIAS_STATE" == writing ]]; then
    echo "::error::alias publish stopped early (exit $rc); rolling back our writes" >&2
    (rollback_aliases) || true
    rc=1
  elif [[ "$CMD" == rollback && $rc -ne 0 ]]; then
    report_failed_rollback
  fi
  rm -rf "$WORK"
  exit "$rc"
}
trap on_exit EXIT
ERR="$WORK/stderr"

blob() {
  az storage blob "$@" "${AUTH[@]}" --container-name "$AZ_CONTAINER" --only-show-errors
}

sha() {
  sha256sum "$1" | cut -d' ' -f1
}

# The SDK version embedded in a built lr.js / lr.min.js, or "" if there is none.
sdk_version() {
  { grep -oE "_version[[:space:]]*=[[:space:]]*[\"'][^\"']+[\"']" "$1" || true; } |
    head -n1 | sed -E "s/.*[\"']([^\"']+)[\"']$/\1/"
}

# True if version $1 is strictly newer than $2.
newer_than() {
  [[ "$1" != "$2" && "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n1)" == "$1" ]]
}

condition_failed() {
  grep -qE 'ConditionNotMet|BlobAlreadyExists' "$ERR"
}

run_hook() {
  [[ -z "${AZ_CDN_TEST_HOOK:-}" ]] || "$AZ_CDN_TEST_HOOK" "$@"
}

# read_blob <name> <out-file>: sets READ_ETAG and writes the bytes of exactly that ETag.
# Returns 0 found, 1 not found, 2 changed while reading (read again). Any other error exits.
read_blob() {
  local name="$1" out="$2" properties
  if [[ -n "${AZ_CDN_TEST_READ_HOOK:-}" ]] && ! "$AZ_CDN_TEST_READ_HOOK" "$name"; then
    die "could not read $name (test hook)"
  fi
  if properties="$(blob show --name "$name" --query '{etag:properties.etag, cache:properties.contentSettings.cacheControl}' -o json 2>"$ERR")"; then
    IFS=$'\t' read -r READ_ETAG READ_CACHE < <(jq -r '[.etag, .cache // ""] | @tsv' <<< "$properties")
    [[ -n "$READ_ETAG" ]] || die "no ETag for $name"
    if blob download --name "$name" --file "$out" --if-match "$READ_ETAG" --overwrite --no-progress -o none 2>"$ERR"; then
      return 0
    fi
    condition_failed && return 2
    cat "$ERR" >&2
    die "could not download $name"
  fi
  grep -q BlobNotFound "$ERR" && return 1
  cat "$ERR" >&2
  die "could not read $name"
}

# put <source> <name> <cache-control> <condition...>: sets PUT_ETAG to the ETag of our write.
# Returns 0 written, 2 the condition failed (someone else wrote), 1 any other error.
put() {
  local src="$1" name="$2" cache="$3"
  shift 3
  if PUT_ETAG="$(blob upload --name "$name" --file "$src" --overwrite \
    --content-type "$CONTENT_TYPE" --content-cache-control "$cache" "$@" \
    --no-progress --query etag -o tsv 2>"$ERR")"; then
    return 0
  fi
  condition_failed && return 2
  cat "$ERR" >&2
  return 1
}

if [[ "$CMD" != rollback ]]; then
  for file in "${FILES[@]}"; do
    [[ -f "$DIST/$file" ]] || die "$DIST/$file is missing"
    [[ "$(sdk_version "$DIST/$file")" == "$VERSION" ]] || die "$DIST/$file does not contain SDK $VERSION"
  done
fi

publish_versioned() {
  local file name src expected attempt rc published
  for file in "${FILES[@]}"; do
    name="web/v${VERSION}/${file}"
    src="$DIST/$file"
    expected="$(sha "$src")"
    published=false
    for ((attempt = 1; attempt <= MAX_ATTEMPTS; attempt++)); do
      rc=0
      read_blob "$name" "$WORK/existing" || rc=$?
      if [[ $rc -eq 2 ]]; then
        continue
      elif [[ $rc -eq 0 ]]; then
        [[ "$(sha "$WORK/existing")" == "$expected" ]] || die "Refusing to overwrite immutable artifact $name"
        if blob update --name "$name" --content-type "$CONTENT_TYPE" \
          --content-cache-control "$CACHE_IMMUTABLE" --if-match "$READ_ETAG" -o none 2>"$ERR"; then
          echo "$name already contains the expected artifact; headers re-set"
          published=true
          break
        fi
        condition_failed && continue
        cat "$ERR" >&2
        die "could not update $name"
      fi
      run_hook before_write "$name" || die "write of $name failed (test hook)"
      rc=0
      put "$src" "$name" "$CACHE_IMMUTABLE" --if-none-match '*' || rc=$?
      if [[ $rc -eq 0 ]]; then
        echo "uploaded $name"
        published=true
        break
      fi
      [[ $rc -eq 2 ]] || die "could not upload $name"
    done
    [[ "$published" == true ]] || die "$name kept changing; gave up after $MAX_ATTEMPTS attempts"

    read_blob "$name" "$WORK/check" || die "$name is missing after upload"
    [[ "$(sha "$WORK/check")" == "$expected" ]] || die "$name does not hold the expected bytes"
  done
}

publish_candidate() {
  [[ "${AZ_CDN_CANDIDATE_ID:-}" =~ ^[0-9]+-[0-9]+$ ]] || die "invalid candidate run ID"
  local name="web/candidates/$AZ_CDN_CANDIDATE_ID/lr.js"
  if ! put "$DIST/$ALIAS_BUILD" "$name" "$CACHE_ALIAS" --if-none-match '*'; then
    read_blob "$name" "$WORK/candidate" || die "could not read $name"
    cmp -s "$WORK/candidate" "$DIST/$ALIAS_BUILD" || die "$name has different bytes"
    [[ "$READ_CACHE" == "$CACHE_ALIAS" ]] || die "$name has different cache headers"
  fi
}

declare -A WROTE_ETAG=() HAD_PREVIOUS=() PREVIOUS_CACHE=() RESTORE_CACHE=() SAVED_CACHE=()

save_previous() {
  local file="$1" backup="web/rollback/$VERSION/$1" cache="$2" rc=0
  put "$WORK/$file.previous" "$backup" "$cache" --if-none-match '*' || rc=$?
  if [[ $rc -eq 2 ]]; then
    read_blob "$backup" "$WORK/$file.backup" &&
      cmp -s "$WORK/$file.previous" "$WORK/$file.backup" &&
      [[ "$READ_CACHE" == "$cache" ]]
  else
    [[ $rc -eq 0 ]]
  fi
}

# In backup mode, save an older alias without advancing it.
advance_alias() {
  local file="$1" phase="${2:-write}" name="web/v1/$1" src="$DIST/$ALIAS_BUILD"
  local ours current attempt rc cache_before cache="$CACHE_ALIAS"
  if [[ "$CMD" == rollback ]]; then
    src="$WORK/$file.restore"
    cache="${RESTORE_CACHE[$file]}"
  fi
  local previous="$WORK/$file.previous"
  local -a condition
  ours="$(sha "$src")"
  for ((attempt = 1; attempt <= MAX_ATTEMPTS; attempt++)); do
    current=""
    rc=0
    read_blob "$name" "$previous" || rc=$?
    if [[ $rc -eq 2 ]]; then
      echo "$name changed while reading; reading again"
      continue
    elif [[ $rc -eq 0 ]]; then
      current="$(sdk_version "$previous")"
      if [[ ! "$current" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        echo "::error::cannot read the SDK version of the current $name; refusing to guess" >&2
        return 1
      fi
      if [[ "$CMD" == rollback ]]; then
        if [[ "$(sha "$previous")" == "$ours" && "$READ_CACHE" == "$cache" ]]; then
          return 0
        fi
        [[ "$current" == "$VERSION" ]] || die "refusing rollback of $name at $current"
      elif [[ "$current" == "$VERSION" ]]; then
        if [[ "$(sha "$previous")" == "$ours" ]]; then
          echo "$name is already at $VERSION"
          return 0
        fi
        echo "::error::$name is at $VERSION but holds different bytes; inspect it before retrying" >&2
        return 1
      fi
      if [[ "$CMD" == alias ]] && newer_than "$current" "$VERSION"; then
        echo "::notice::$name is at newer $current; leaving it (this run publishes $VERSION)"
        return 0
      fi
      condition=(--if-match "$READ_ETAG")
      HAD_PREVIOUS[$file]=true
      PREVIOUS_CACHE[$file]="$READ_CACHE"
      if [[ "$phase" == backup ]]; then
        cache_before="$READ_CACHE"
        save_previous "$file" "$cache_before" || die "could not save rollback copy for $name"
        mv "$previous" "$WORK/$file.saved" || return 1
        SAVED_CACHE[$file]="$cache_before"
        return 0
      fi
      if [[ "$CMD" == alias ]] &&
        { ! cmp -s "$previous" "$WORK/$file.saved" ||
          [[ "$READ_CACHE" != "${SAVED_CACHE[$file]:-}" ]]; }; then
        die "$name no longer matches its rollback copy"
      fi
    else
      [[ "$CMD" == alias ]] || die "$name is missing, refusing rollback"
      [[ "$phase" != backup ]] || return 0
      [[ ! -f "$WORK/$file.saved" ]] || die "$name disappeared after its rollback copy was saved"
      condition=(--if-none-match '*')
      HAD_PREVIOUS[$file]=false
    fi

    if ! run_hook before_write "$name"; then
      echo "::error::write of $name failed (test hook)" >&2
      return 1
    fi
    rc=0
    put "$src" "$name" "$cache" "${condition[@]}" || rc=$?
    if [[ $rc -eq 0 ]]; then
      WROTE_ETAG[$file]="$PUT_ETAG"
      echo "$name now contains SDK $(sdk_version "$src")"
      return 0
    elif [[ $rc -eq 2 ]]; then
      echo "$name changed since it was read; reading again"
      continue
    fi
    echo "::error::could not write $name" >&2
    return 1
  done
  echo "::error::$name kept changing; gave up after $MAX_ATTEMPTS attempts" >&2
  return 1
}

# The alias must now be at our version (same bytes) or newer.
verify_alias() {
  local file="$1" name="web/v1/$1" current
  if ! read_blob "$name" "$WORK/$file.now"; then
    echo "::error::$name is missing after the update" >&2
    return 1
  fi
  if [[ "$CMD" == rollback ]]; then
    cmp -s "$WORK/$file.now" "$WORK/$file.restore" && [[ "$READ_CACHE" == "${RESTORE_CACHE[$file]}" ]]
    return $?
  fi
  current="$(sdk_version "$WORK/$file.now")"
  if [[ "$current" == "$VERSION" ]]; then
    [[ "$(sha "$WORK/$file.now")" == "$(sha "$DIST/$ALIAS_BUILD")" ]] && return 0
    echo "::error::$name is at $VERSION but does not hold this build's bytes" >&2
    return 1
  fi
  [[ "$current" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && newer_than "$current" "$VERSION" && return 0
  echo "::error::$name is at '$current', older than $VERSION" >&2
  return 1
}

# Undo only our own writes, and only while they are still the current blob.
rollback_aliases() {
  local file name etag incomplete=false rc
  for file in lr.min.js lr.js; do
    etag="${WROTE_ETAG[$file]:-}"
    [[ -n "$etag" ]] || continue
    name="web/v1/$file"
    rc=0
    if [[ "${HAD_PREVIOUS[$file]}" == true ]]; then
      put "$WORK/$file.previous" "$name" "${PREVIOUS_CACHE[$file]}" --if-match "$etag" || rc=$?
    else
      blob delete --name "$name" --if-match "$etag" 2>"$ERR" || { condition_failed && rc=2 || rc=1; }
    fi
    case $rc in
      0) echo "rolled back $name" ;;
      2) echo "::warning::$name changed after our write; keeping that newer write" ;;
      *)
        cat "$ERR" >&2
        incomplete=true
        ;;
    esac
  done
  if [[ "$incomplete" == true ]]; then
    echo "::error::Azure v1 alias rollback was incomplete; inspect both blobs before retrying" >&2
  fi
}

publish_alias() {
  local file
  for file in "${FILES[@]}"; do
    advance_alias "$file" backup || exit 1
  done
  ALIAS_STATE=writing
  if advance_alias lr.js && advance_alias lr.min.js && verify_alias lr.js && verify_alias lr.min.js; then
    ALIAS_STATE=complete
    return 0
  fi
  ALIAS_STATE=rolled-back
  rollback_aliases
  exit 1
}

report_failed_rollback() {
  local file name
  for file in "${FILES[@]}"; do
    name="web/v1/$file"
    (
      local rc=0 version
      read_blob "$name" "$WORK/$file.status" 2>/dev/null || rc=$?
      case "$rc" in
        0)
          version="$(sdk_version "$WORK/$file.status")"
          printf '%s currently at origin: %s\n' "$name" "${version:-unrecognized SDK version}"
          ;;
        1) printf '%s currently at origin: missing\n' "$name" ;;
        *) exit 1 ;;
      esac
    ) || printf '%s currently at origin: could not verify\n' "$name"
  done >&2
  printf 'Retry rollback: gh workflow run deploy-cdn.yml --repo linkrunner-labs/web-sdk --ref main -f operation=rollback -f version=%s\n' "$VERSION" >&2
}

restore_aliases() {
  local file previous_version current
  for file in "${FILES[@]}"; do
    read_blob "web/rollback/$VERSION/$file" "$WORK/$file.restore" || die "rollback copy of $file unavailable"
    RESTORE_CACHE[$file]="$READ_CACHE"
    previous_version="$(sdk_version "$WORK/$file.restore")"
    if [[ ! "$previous_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || ! newer_than "$VERSION" "$previous_version"; then
      die "invalid rollback copy for $file"
    fi
    read_blob "web/v1/$file" "$WORK/$file.current" || die "current $file unavailable"
    current="$(sdk_version "$WORK/$file.current")"
    if [[ "$current" != "$VERSION" ]] && ! cmp -s "$WORK/$file.current" "$WORK/$file.restore"; then
      die "refusing to roll back $file at $current"
    fi
  done
  advance_alias lr.js && advance_alias lr.min.js && verify_alias lr.js && verify_alias lr.min.js
}

case "$CMD" in
  candidate) publish_candidate ;;
  rollback) restore_aliases ;;
  versioned) publish_versioned ;;
  alias) publish_alias ;;
esac
