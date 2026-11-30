#!/usr/bin/env bash
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:${HOME}/.cargo/bin:${PATH}"

SCRIPT_REALPATH="$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "${BASH_SOURCE[0]}" 2>/dev/null || printf '%s' "${BASH_SOURCE[0]}")"
DEFAULT_REPO_DIR="$(cd "$(dirname "$SCRIPT_REALPATH")/.." && pwd)"
REPO_DIR="${T3CODE_REPO_DIR:-${DEFAULT_REPO_DIR}}"
UPSTREAM_REPO="${T3CODE_UPSTREAM_REPO:-pingdotgg/t3code}"
APP_NAME="T3 Code (Beta).app"
APP_PATH="/Applications/${APP_NAME}"
OFFICIAL_BACKUP_DIR="${HOME}/.t3/official-backup"
OFFICIAL_BACKUP_APP="${OFFICIAL_BACKUP_DIR}/T3 Code (Official).app"
LEGACY_OFFICIAL_BACKUP_APP="/Applications/T3 Code (Official).app"
OFFICIAL_TEAM_ID="ARK85ZXQ4Z"
USERDATA_DIR="${HOME}/.t3/userdata"
MAX_USERDATA_BACKUPS=3
CACHE_DIR="${HOME}/Library/Caches/t3code-local-upgrade"
mkdir -p "$CACHE_DIR"
chmod 700 "$CACHE_DIR" 2>/dev/null || true
LOG_FILE="${CACHE_DIR}/upgrade.log"
LOCK_DIR="${CACHE_DIR}/upgrade.lock"
INSTALLED_STATE_FILE="${CACHE_DIR}/installed-state.json"

MODE="install"
DRY_RUN=0
BUILD_FIRST=0
SYNC_UPSTREAM=0
SKIP_BACKUP=0
JSON_OUTPUT=0
CHECK_OFFICIAL=0
TARGET_TAG=""

usage() {
  cat <<'EOF'
Usage: install-local-build.sh [status|queue|install|official|rollback] [options]

Modes:
  status        Print current install state, local build artifact, live DB migration, pending
                batch queue, and optionally latest official GitHub release (--check-official).
  queue         Print human-readable summary of currently running build vs. accumulated pending
                custom patches and upstream commits waiting for the next batch upgrade.
  install       Safely quit T3 Code, cold-backup ~/.t3/userdata, preserve the official signed
                app once in ~/.t3/official-backup/, install the latest local build from release/,
                clear quarantine, and relaunch T3 Code. (default)
  official      Download the latest stable official macOS ARM64 release from pingdotgg/t3code,
                verify official Apple code signature, cold-backup ~/.t3/userdata, swap, and relaunch.
  rollback      Safely quit T3 Code and restore ~/.t3/official-backup/T3 Code (Official).app.

Options:
  --build           (install) Build macOS ARM64 artifact before quitting and swapping.
  --sync-upstream   (install) Fetch pingdotgg/t3code tags, auto-rebase custom/* or feat/* onto
                    the latest stable vX.Y.Z tag when ahead & DB-compatible, verify, and build
                    before quitting (implies --build; never pushes to remote).
  --tag <tag>       (official) Install a specific official release tag instead of latest stable.
  --check-official  (status) Query GitHub Releases for latest stable official release.
  --json            (status) Output machine-readable JSON.
  --dry-run         Validate artifacts and print plan without quitting or modifying files.
  --skip-backup     Skip creating a ~/.t3/userdata.bak-* snapshot before swapping.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    status|queue|install|official|rollback)
      MODE="$1"
      shift
      ;;
    --build)
      BUILD_FIRST=1
      shift
      ;;
    --sync-upstream)
      SYNC_UPSTREAM=1
      BUILD_FIRST=1
      shift
      ;;
    --tag)
      if [[ $# -lt 2 ]]; then
        echo "Missing value for --tag" >&2
        exit 2
      fi
      TARGET_TAG="$2"
      shift 2
      ;;
    --check-official)
      CHECK_OFFICIAL=1
      shift
      ;;
    --json)
      JSON_OUTPUT=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --skip-backup)
      SKIP_BACKUP=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -n "$TARGET_TAG" && ! "$TARGET_TAG" =~ ^v?[0-9A-Za-z._-]+$ ]]; then
  echo "Invalid release tag format: ${TARGET_TAG}" >&2
  exit 2
fi

if [[ "$SYNC_UPSTREAM" -eq 1 && "$MODE" != "install" ]]; then
  echo "Error: --sync-upstream is only supported with 'install' mode." >&2
  exit 2
fi

find_running_app_pids() {
  ps -axo pid=,command= | awk -v needle="${APP_PATH}/Contents/MacOS/" '
    {
      pid = $1
      cmd = $0
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "", cmd)
      if (index(cmd, needle) == 1) print pid
    }
  '
}

is_lock_live() {
  [[ -d "$LOCK_DIR" ]] || return 1
  local pid
  pid=$(cat "${LOCK_DIR}/pid" 2>/dev/null || true)
  if [[ ! "$pid" =~ ^[0-9]+$ ]]; then
    return 1
  fi
  if ! kill -0 "$pid" 2>/dev/null; then
    return 1
  fi
  local cmd
  cmd=$(ps -p "$pid" -o command= 2>/dev/null || true)
  [[ "$cmd" == *"t3code-upgrade-worker"* || "$cmd" == *"install-local-build.sh"* ]]
}

acquire_lock_atomic() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" >"${LOCK_DIR}/pid"
    return 0
  fi
  if is_lock_live; then
    return 1
  fi
  # Stale lock from a dead process; clean once and retry atomically.
  rm -rf "$LOCK_DIR" 2>/dev/null || true
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" >"${LOCK_DIR}/pid"
    return 0
  fi
  return 1
}

find_latest_artifact() {
  local zip_file dmg_file
  zip_file=$(ls -t "${REPO_DIR}/release"/T3-Code-*-arm64.zip 2>/dev/null | head -n 1 || true)
  if [[ -n "$zip_file" && -f "$zip_file" ]]; then
    printf 'zip|%s\n' "$zip_file"
    return 0
  fi
  dmg_file=$(ls -t "${REPO_DIR}/release"/T3-Code-*-arm64.dmg 2>/dev/null | head -n 1 || true)
  if [[ -n "$dmg_file" && -f "$dmg_file" ]]; then
    printf 'dmg|%s\n' "$dmg_file"
    return 0
  fi
  return 1
}

is_official_signed_app() {
  local target="$1"
  [[ -d "$target" ]] || return 1
  local info
  info=$(codesign -dv "$target" 2>&1 || true)
  [[ "$info" == *"TeamIdentifier=${OFFICIAL_TEAM_ID}"* ]]
}

read_app_version() {
  local target="$1"
  local plist="${target}/Contents/Info.plist"
  if [[ ! -f "$plist" ]]; then
    return 0
  fi
  /usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$plist" 2>/dev/null || true
}

read_live_migration_id() {
  if [[ -f "${USERDATA_DIR}/statev2.sqlite" ]] && command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 -readonly "${USERDATA_DIR}/statev2.sqlite" \
      "SELECT MAX(migration_id) FROM effect_sql_migrations;" 2>/dev/null || true
  fi
}

query_official_release_json() {
  local requested_tag="${1:-}"
  python3 - "$UPSTREAM_REPO" "$requested_tag" <<'PY'
import json, re, shutil, subprocess, sys, urllib.request

repo = sys.argv[1]
requested_tag = sys.argv[2].strip()

def fetch_releases():
    gh = shutil.which("gh")
    if gh:
        try:
            endpoint = (
                f"repos/{repo}/releases/tags/{requested_tag}"
                if requested_tag
                else f"repos/{repo}/releases?per_page=30"
            )
            out = subprocess.check_output([gh, "api", endpoint], stderr=subprocess.DEVNULL, timeout=8)
            data = json.loads(out.decode("utf-8"))
            return [data] if isinstance(data, dict) else data
        except Exception:
            pass
    url = (
        f"https://api.github.com/repos/{repo}/releases/tags/{requested_tag}"
        if requested_tag
        else f"https://api.github.com/repos/{repo}/releases?per_page=30"
    )
    req = urllib.request.Request(
        url,
        headers={"Accept": "application/vnd.github+json", "User-Agent": "t3code-local-upgrade"},
    )
    with urllib.request.urlopen(req, timeout=8) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        return [data] if isinstance(data, dict) else data

def is_stable_release(rel):
    if rel.get("draft") or rel.get("prerelease"):
        return False
    tag = str(rel.get("tag_name") or "")
    if re.search(r"-(?:nightly|preview|alpha|beta|rc)\b", tag, re.IGNORECASE):
        return False
    return tag.startswith("v")

def pick_arm64_asset(rel):
    assets = rel.get("assets") or []
    for ext in (".zip", ".dmg"):
        pattern = re.compile(rf"^T3-Code-.+-arm64{re.escape(ext)}$")
        for asset in assets:
            name = str(asset.get("name") or "")
            if pattern.match(name):
                return {
                    "kind": "zip" if ext == ".zip" else "dmg",
                    "name": name,
                    "url": str(asset.get("browser_download_url") or ""),
                }
    return None

try:
    releases = fetch_releases()
except Exception:
    print("null")
    sys.exit(0)

chosen = None
for rel in releases:
    if not requested_tag and not is_stable_release(rel):
        continue
    asset = pick_arm64_asset(rel)
    if asset and asset["url"]:
        tag = str(rel.get("tag_name") or "")
        version = tag[1:] if tag.startswith("v") else tag
        chosen = {
            "tag": tag,
            "version": version,
            "publishedAt": str(rel.get("published_at") or ""),
            "assetKind": asset["kind"],
            "assetName": asset["name"],
            "assetUrl": asset["url"],
        }
        break

print(json.dumps(chosen))
PY
}

emit_status_json() {
  local installed_kind="missing"
  local installed_version=""
  if [[ -d "$APP_PATH" ]]; then
    installed_version=$(read_app_version "$APP_PATH")
    if is_official_signed_app "$APP_PATH"; then
      installed_kind="official"
    else
      installed_kind="custom"
    fi
  fi

  local has_official_backup=0
  local official_backup_version=""
  if is_official_signed_app "$OFFICIAL_BACKUP_APP"; then
    has_official_backup=1
    official_backup_version=$(read_app_version "$OFFICIAL_BACKUP_APP")
  elif is_official_signed_app "$LEGACY_OFFICIAL_BACKUP_APP"; then
    has_official_backup=1
    official_backup_version=$(read_app_version "$LEGACY_OFFICIAL_BACKUP_APP")
  fi

  local repo_branch="" repo_base_tag=""
  if command -v git >/dev/null 2>&1 && git -C "$REPO_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    repo_branch=$(git -C "$REPO_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
    local merge_base=""
    merge_base=$(git -C "$REPO_DIR" merge-base HEAD upstream/main 2>/dev/null || git -C "$REPO_DIR" merge-base HEAD main 2>/dev/null || true)
    if [[ -n "$merge_base" ]]; then
      repo_base_tag=$(
        git -C "$REPO_DIR" describe --tags --exact-match --match 'v[0-9]*.[0-9]*.[0-9]*' --exclude '*-*' "$merge_base" 2>/dev/null ||
          git -C "$REPO_DIR" describe --tags --match 'v[0-9]*.[0-9]*.[0-9]*' --exclude '*-*' "$merge_base" 2>/dev/null ||
          git -C "$REPO_DIR" rev-parse --short=10 "$merge_base" 2>/dev/null ||
          true
      )
    fi
  fi

  local local_kind="" local_path="" local_mtime="" local_version=""
  if spec=$(find_latest_artifact); then
    local_kind="${spec%%|*}"
    local_path="${spec#*|}"
    local_mtime=$(python3 -c 'import os, datetime, sys; print(datetime.datetime.fromtimestamp(os.path.getmtime(sys.argv[1]), datetime.timezone.utc).isoformat().replace("+00:00", "Z"))' "$local_path" 2>/dev/null || true)
    local_version=$(basename "$local_path" | sed -E 's/^T3-Code-(.+)-arm64\.(zip|dmg)$/\1/' || true)
  fi

  local live_migration=""
  live_migration=$(read_live_migration_id)

  local official_json="null"
  if [[ "$CHECK_OFFICIAL" -eq 1 ]]; then
    official_json=$(query_official_release_json "$TARGET_TAG")
  fi

  local upgrade_in_progress=0
  if is_lock_live; then
    upgrade_in_progress=1
  fi

  python3 - \
    "$installed_kind" \
    "$installed_version" \
    "$has_official_backup" \
    "$official_backup_version" \
    "$local_kind" \
    "$local_path" \
    "$local_version" \
    "$local_mtime" \
    "$live_migration" \
    "$official_json" \
    "$LOG_FILE" \
    "$REPO_DIR" \
    "$repo_branch" \
    "$repo_base_tag" \
    "$upgrade_in_progress" \
    "$INSTALLED_STATE_FILE" <<'PY'
import json, os, subprocess, sys

(
    installed_kind,
    installed_version,
    has_official_backup,
    official_backup_version,
    local_kind,
    local_path,
    local_version,
    local_mtime,
    live_migration,
    official_json,
    log_file,
    repo_dir,
    repo_branch,
    repo_base_tag,
    upgrade_in_progress,
    installed_state_file,
) = sys.argv[1:]

local_build = (
    {
        "kind": local_kind,
        "path": local_path,
        "version": local_version or None,
        "modifiedAt": local_mtime or None,
    }
    if local_path
    else None
)

try:
    official_release = json.loads(official_json)
except Exception:
    official_release = None

installed_state = None
if installed_state_file and os.path.isfile(installed_state_file):
    try:
        with open(installed_state_file, encoding="utf-8") as fh:
            installed_state = json.load(fh)
    except Exception:
        installed_state = None

pending_queue = None
if repo_dir and os.path.isdir(os.path.join(repo_dir, ".git")):
    try:
        mb = subprocess.check_output(
            ["git", "-C", repo_dir, "merge-base", "HEAD", "upstream/main"],
            text=True,
            stderr=subprocess.DEVNULL,
        ).strip()
    except Exception:
        try:
            mb = subprocess.check_output(
                ["git", "-C", repo_dir, "merge-base", "HEAD", "main"],
                text=True,
                stderr=subprocess.DEVNULL,
            ).strip()
        except Exception:
            mb = ""
    if mb:
        raw_log = subprocess.check_output(
            ["git", "-C", repo_dir, "log", "--reverse", "--format=%h%x09%s", f"{mb}..HEAD"],
            text=True,
            stderr=subprocess.DEVNULL,
        ).splitlines()
        installed_subjects = set((installed_state or {}).get("installedPatchSubjects") or [])
        all_custom = []
        pending_custom = []
        for line in raw_log:
            if "\t" not in line:
                continue
            sha, subj = line.split("\t", 1)
            entry = {"sha": sha, "subject": subj}
            all_custom.append(entry)
            if subj not in installed_subjects:
                pending_custom.append(entry)
        inst_base = (installed_state or {}).get("installedBaseTag")
        upstream_ahead = None
        if inst_base:
            try:
                cnt_out = subprocess.check_output(
                    ["git", "-C", repo_dir, "rev-list", "--count", f"{inst_base}..{mb}"],
                    text=True,
                    stderr=subprocess.DEVNULL,
                ).strip()
                upstream_ahead = int(cnt_out)
            except Exception:
                upstream_ahead = None
        pending_queue = {
            "installedBaseTag": inst_base,
            "stagedBaseTag": repo_base_tag or None,
            "pendingUpstreamCommitsInBranch": upstream_ahead,
            "totalCustomPatchesOnBranch": len(all_custom),
            "pendingCustomPatchCount": len(pending_custom),
            "pendingCustomPatches": pending_custom,
        }

migration_id = int(live_migration) if live_migration.isdigit() else None

payload = {
    "installedKind": installed_kind,
    "installedVersion": installed_version or None,
    "installedState": installed_state,
    "pendingQueue": pending_queue,
    "hasOfficialBackup": has_official_backup == "1",
    "officialBackupVersion": official_backup_version or None,
    "localBuild": local_build,
    "officialRelease": official_release,
    "liveDbMigrationId": migration_id,
    "logPath": log_file,
    "repoDir": repo_dir,
    "repoBranch": repo_branch or None,
    "repoBaseTag": repo_base_tag or None,
    "upgradeInProgress": upgrade_in_progress == "1",
}
print(json.dumps(payload))
PY
}

if [[ "$MODE" == "status" ]]; then
  if [[ "$JSON_OUTPUT" -eq 1 ]]; then
    emit_status_json
  else
    emit_status_json | python3 -m json.tool
  fi
  exit 0
fi

if [[ "$MODE" == "queue" ]]; then
  STATUS_PAYLOAD="$(emit_status_json)"
  if [[ "$JSON_OUTPUT" -eq 1 ]]; then
    printf '%s\n' "$STATUS_PAYLOAD"
    exit 0
  fi
  python3 - "$STATUS_PAYLOAD" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
inst = d.get("installedState") or {}
pq = d.get("pendingQueue") or {}
print("=== Currently Running T3 Code Build ===")
print(f"  Kind / App Version : {d.get('installedKind')} ({d.get('installedVersion')})")
print(f"  Installed At       : {inst.get('installedAt') or 'unknown'}")
print(f"  Installed Base Tag : {inst.get('installedBaseTag') or 'unknown'} (commit {inst.get('installedCommit') or 'unknown'})")
print(f"  Live DB Migration  : #{d.get('liveDbMigrationId')}")
print("")
print(f"=== Staged Batch Queue on `{d.get('repoBranch')}` (Base: {pq.get('stagedBaseTag')}) ===")
up_cnt = pq.get("pendingUpstreamCommitsInBranch")
if up_cnt is not None:
    print(f"  Pending Upstream Delta : {inst.get('installedBaseTag')} -> {pq.get('stagedBaseTag')} ({up_cnt} upstream commits)")
p_list = pq.get("pendingCustomPatches") or []
print(f"  Pending Custom Patches : {len(p_list)} new (of {pq.get('totalCustomPatchesOnBranch', 0)} total custom patches on branch)")
for idx, item in enumerate(p_list, 1):
    print(f"    {idx}. [{item['sha']}] {item['subject']}")
if not p_list and (up_cnt or 0) == 0:
    print("  (Running app is completely caught up with staged branch.)")
else:
    print("")
    print("  When ready for a combined batch upgrade, run:")
    print("    ./scripts/install-local-build.sh install --sync-upstream")
PY
  exit 0
fi

ARTIFACT_KIND=""
ARTIFACT_PATH=""
OFFICIAL_URL=""
OFFICIAL_ASSET_NAME=""
OFFICIAL_TAG=""

if [[ "$MODE" == "install" ]]; then
  if [[ "$BUILD_FIRST" -eq 0 ]]; then
    if ! artifact_spec=$(find_latest_artifact); then
      echo "Error: No built ARM64 artifact found in ${REPO_DIR}/release (expected T3-Code-*-arm64.zip or .dmg)." >&2
      echo "Run with --build or execute 'vp run dist:desktop:dmg:arm64' first." >&2
      exit 1
    fi
    ARTIFACT_KIND="${artifact_spec%%|*}"
    ARTIFACT_PATH="${artifact_spec#*|}"
    echo "[upgrade] Selected local artifact (${ARTIFACT_KIND}): ${ARTIFACT_PATH}"
  else
    if [[ ! -d "$REPO_DIR" ]]; then
      echo "Error: Repo directory not found: ${REPO_DIR}" >&2
      exit 1
    fi
    if [[ "$SYNC_UPSTREAM" -eq 1 ]]; then
      if ! command -v git >/dev/null 2>&1; then
        echo "Error: 'git' is required for --sync-upstream." >&2
        exit 1
      fi
      if ! git -C "$REPO_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        echo "Error: ${REPO_DIR} is not a valid git repository." >&2
        exit 1
      fi
      for state_marker in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD BISECT_LOG; do
        marker_path=$(git -C "$REPO_DIR" rev-parse --git-path "$state_marker" 2>/dev/null || true)
        if [[ -n "$marker_path" && -e "$marker_path" ]]; then
          echo "Error: Git operation (${state_marker}) is already in progress in ${REPO_DIR}." >&2
          exit 1
        fi
      done
      sync_branch=$(git -C "$REPO_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
      if [[ -z "$sync_branch" ]]; then
        echo "Error: ${REPO_DIR} is on a detached HEAD; switch to custom/* or feat/* before --sync-upstream." >&2
        exit 1
      fi
      if [[ "$sync_branch" != custom/* && "$sync_branch" != feat/* ]]; then
        echo "Error: Refusing --sync-upstream on branch '${sync_branch}'; switch to custom/* or feat/* first." >&2
        exit 1
      fi
      if [[ -n "$(git -C "$REPO_DIR" status --porcelain)" ]]; then
        echo "Error: Working tree in ${REPO_DIR} has uncommitted files; commit or stash before --sync-upstream." >&2
        exit 1
      fi
      if ! git -C "$REPO_DIR" remote get-url upstream >/dev/null 2>&1; then
        echo "Error: Git remote 'upstream' is not configured in ${REPO_DIR}." >&2
        exit 1
      fi
      echo "[upgrade] Will sync branch '${sync_branch}' with latest upstream stable tag before building."
    fi
    if ! (
      # shellcheck disable=SC1090
      if [[ -f "${HOME}/.config/vite-plus/env" ]]; then
        source "${HOME}/.config/vite-plus/env"
      fi &&
      command -v vp >/dev/null 2>&1
    ); then
      echo "Error: 'vp' (Vite+) was not found in PATH or ~/.config/vite-plus/env." >&2
      exit 1
    fi
    echo "[upgrade] Will build fresh ARM64 artifact in ${REPO_DIR} before quitting T3 Code."
  fi
elif [[ "$MODE" == "official" ]]; then
  official_json=$(query_official_release_json "$TARGET_TAG")
  if [[ "$official_json" == "null" || -z "$official_json" ]]; then
    echo "Error: Could not find a matching official macOS ARM64 release on ${UPSTREAM_REPO}." >&2
    exit 1
  fi
  IFS=$'\t' read -r OFFICIAL_TAG ARTIFACT_KIND OFFICIAL_ASSET_NAME OFFICIAL_URL < <(
    python3 -c 'import json, sys; d = json.loads(sys.argv[1]); print("\t".join([d["tag"], d["assetKind"], d["assetName"], d["assetUrl"]]))' "$official_json"
  )
  echo "[upgrade] Selected official release ${OFFICIAL_TAG} (${ARTIFACT_KIND}): ${OFFICIAL_ASSET_NAME}"
elif [[ "$MODE" == "rollback" ]]; then
  if ! is_official_signed_app "$OFFICIAL_BACKUP_APP" && ! is_official_signed_app "$LEGACY_OFFICIAL_BACKUP_APP"; then
    echo "Error: Valid official signed backup not found at ${OFFICIAL_BACKUP_APP}." >&2
    exit 1
  fi
  echo "[rollback] Official backup verified."
fi

LIVE_MIGRATION=$(read_live_migration_id)
if [[ -n "$LIVE_MIGRATION" ]]; then
  echo "[upgrade] Live ~/.t3/userdata/statev2.sqlite migration_id: ${LIVE_MIGRATION}"
fi

RUNNING_PIDS=$(find_running_app_pids | tr '\n' ' ' | sed 's/[[:space:]]*$//')
if [[ -n "$RUNNING_PIDS" ]]; then
  echo "[upgrade] Running app PIDs to quit gracefully: ${RUNNING_PIDS}"
else
  echo "[upgrade] Running app PIDs: none"
fi

if is_official_signed_app "$APP_PATH"; then
  echo "[upgrade] Current installed app is officially signed (${OFFICIAL_TEAM_ID})."
  if [[ "$MODE" == "install" && ! -d "$OFFICIAL_BACKUP_APP" ]]; then
    echo "[upgrade] Will preserve a verified hidden copy at: ${OFFICIAL_BACKUP_APP}"
  fi
elif [[ -d "$APP_PATH" ]]; then
  echo "[upgrade] Current installed app is a local/custom build."
else
  echo "[upgrade] No existing app at ${APP_PATH}; fresh install."
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] Mode: ${MODE}"
  echo "[dry-run] Build first: $([[ "$BUILD_FIRST" -eq 1 ]] && echo "yes" || echo "no")"
  echo "[dry-run] Sync upstream stable tag: $([[ "$SYNC_UPSTREAM" -eq 1 ]] && echo "yes" || echo "no")"
  echo "[dry-run] Target app: ${APP_PATH}"
  echo "[dry-run] Official hidden backup: ${OFFICIAL_BACKUP_APP}"
  echo "[dry-run] Cold backup userdata: $([[ "$SKIP_BACKUP" -eq 1 ]] && echo "skipped" || echo "yes (keep latest ${MAX_USERDATA_BACKUPS})")"
  echo "[dry-run] Lock dir: ${LOCK_DIR}"
  echo "[dry-run] Log file when executed: ${LOG_FILE}"
  echo "[dry-run] Validation passed. Re-run without --dry-run to apply."
  exit 0
fi

# Atomically claim the upgrade lock in the launcher before spawning the worker.
if ! acquire_lock_atomic; then
  existing_pid=$(cat "${LOCK_DIR}/pid" 2>/dev/null || echo "unknown")
  echo "Another T3 Code upgrade is already running (PID ${existing_pid}). See ${LOG_FILE}." >&2
  exit 1
fi

WORKER_SCRIPT=$(mktemp "${CACHE_DIR}/t3code-upgrade-worker.XXXXXX.sh")
chmod 700 "$WORKER_SCRIPT"

release_lock_on_launcher_error() {
  rm -rf "$LOCK_DIR" "$WORKER_SCRIPT" 2>/dev/null || true
}
trap release_lock_on_launcher_error ERR

cat >"$WORKER_SCRIPT" <<'WORKER_EOF'
#!/usr/bin/env bash
set -euo pipefail
trap '' HUP TERM
export PATH="/opt/homebrew/bin:/usr/local/bin:${HOME}/.cargo/bin:${PATH}"

MODE="$1"
APP_NAME="$2"
APP_PATH="$3"
OFFICIAL_BACKUP_DIR="$4"
OFFICIAL_BACKUP_APP="$5"
LEGACY_OFFICIAL_BACKUP_APP="$6"
OFFICIAL_TEAM_ID="$7"
USERDATA_DIR="$8"
MAX_USERDATA_BACKUPS="$9"
SKIP_BACKUP="${10}"
BUILD_FIRST="${11}"
SYNC_UPSTREAM="${12}"
REPO_DIR="${13}"
ARTIFACT_KIND="${14}"
ARTIFACT_PATH="${15}"
OFFICIAL_URL="${16}"
OFFICIAL_ASSET_NAME="${17}"
OFFICIAL_TAG="${18}"
LOCK_DIR="${19}"
LOG_FILE="${20}"
SELF_SCRIPT="${21}"

STAGING_DIR=""
DOWNLOAD_DIR=""
MOUNT_POINT=""
OFFICIAL_TMP_APP=""
BUILD_MARKER=""
PREV_APP=""
SYNC_RESTORE_SHA=""
SYNC_LOCKFILE_CHANGED=0
QUIT_DONE=0
SUCCEEDED=0
NOTIFIED=0

printf '%s\n' "$$" >"${LOCK_DIR}/pid"

find_running_app_pids() {
  ps -axo pid=,command= | awk -v needle="${APP_PATH}/Contents/MacOS/" '
    {
      pid = $1
      cmd = $0
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "", cmd)
      if (index(cmd, needle) == 1) print pid
    }
  '
}

notify() {
  local title="$1"
  local message="$2"
  local esc_title="${title//\\/\\\\}"
  esc_title="${esc_title//\"/\\\"}"
  local esc_msg="${message//\\/\\\\}"
  esc_msg="${esc_msg//\"/\\\"}"
  osascript -e "display notification \"${esc_msg}\" with title \"${esc_title}\"" >/dev/null 2>&1 || true
}

relaunch_app() {
  local proxy_launcher="${HOME}/Applications/T3 Code（系统代理）.command"
  if [[ "$APP_PATH" == "/Applications/T3 Code (Beta).app" && -x "$proxy_launcher" ]]; then
    if "$proxy_launcher"; then
      echo "[worker] Relaunched ${APP_PATH} via system-proxy launcher (${proxy_launcher})."
      return 0
    fi
    echo "[worker] System-proxy launcher exited non-zero; falling back to plain open -a."
  fi
  open -a "$APP_PATH"
}

ensure_official_backup_dir() {
  mkdir -p "$OFFICIAL_BACKUP_DIR"
  chmod 700 "$OFFICIAL_BACKUP_DIR" 2>/dev/null || true
  : >"${OFFICIAL_BACKUP_DIR}/.metadata_never_index"
}

migrate_legacy_official_backup_if_needed() {
  [[ -d "$LEGACY_OFFICIAL_BACKUP_APP" ]] || return 0
  local legacy_sig existing_sig=""
  legacy_sig=$(codesign -dv "$LEGACY_OFFICIAL_BACKUP_APP" 2>&1 || true)
  [[ "$legacy_sig" == *"TeamIdentifier=${OFFICIAL_TEAM_ID}"* ]] || return 0

  ensure_official_backup_dir || return 0
  if [[ -d "$OFFICIAL_BACKUP_APP" ]]; then
    existing_sig=$(codesign -dv "$OFFICIAL_BACKUP_APP" 2>&1 || true)
    if [[ "$existing_sig" != *"TeamIdentifier=${OFFICIAL_TEAM_ID}"* ]]; then
      rm -rf "$OFFICIAL_BACKUP_APP" 2>/dev/null || true
    fi
  fi
  if [[ ! -d "$OFFICIAL_BACKUP_APP" ]]; then
    echo "[worker] Migrating legacy official backup ${LEGACY_OFFICIAL_BACKUP_APP} -> ${OFFICIAL_BACKUP_APP}..."
    OFFICIAL_TMP_APP="${OFFICIAL_BACKUP_DIR}/.T3-Code-official-tmp-$$.app"
    if ditto "$LEGACY_OFFICIAL_BACKUP_APP" "$OFFICIAL_TMP_APP" 2>/dev/null &&
      codesign --verify --deep --strict "$OFFICIAL_TMP_APP" 2>/dev/null &&
      mv "$OFFICIAL_TMP_APP" "$OFFICIAL_BACKUP_APP" 2>/dev/null; then
      OFFICIAL_TMP_APP=""
    else
      echo "[worker] Warning: best-effort migration of legacy official backup failed; keeping ${LEGACY_OFFICIAL_BACKUP_APP}."
      rm -rf "$OFFICIAL_TMP_APP" 2>/dev/null || true
      OFFICIAL_TMP_APP=""
      return 0
    fi
  fi
  existing_sig=$(codesign -dv "$OFFICIAL_BACKUP_APP" 2>&1 || true)
  if [[ "$existing_sig" == *"TeamIdentifier=${OFFICIAL_TEAM_ID}"* ]]; then
    rm -rf "$LEGACY_OFFICIAL_BACKUP_APP" 2>/dev/null ||
      echo "[worker] Warning: could not remove legacy ${LEGACY_OFFICIAL_BACKUP_APP}; continuing."
  fi
}

is_git_rebase_active() {
  local m1 m2
  m1=$(git -C "$REPO_DIR" rev-parse --git-path rebase-merge 2>/dev/null || true)
  m2=$(git -C "$REPO_DIR" rev-parse --git-path rebase-apply 2>/dev/null || true)
  [[ ( -n "$m1" && -e "$m1" ) || ( -n "$m2" && -e "$m2" ) ]]
}

restore_synced_branch_safely() {
  [[ -n "$SYNC_RESTORE_SHA" ]] || return 0
  local target_sha="$SYNC_RESTORE_SHA"
  local need_reinstall="$SYNC_LOCKFILE_CHANGED"
  SYNC_RESTORE_SHA=""
  SYNC_LOCKFILE_CHANGED=0

  if is_git_rebase_active; then
    git -C "$REPO_DIR" rebase --abort >/dev/null 2>&1 || true
  fi

  if [[ -n "$(git -C "$REPO_DIR" status --porcelain 2>/dev/null || true)" ]]; then
    local stash_label="t3code-upgrade-auto-stash-$(date '+%Y%m%d-%H%M%S')"
    echo "[worker] Detected uncommitted files before restoring ${target_sha:0:10}; saving to git stash (${stash_label})..."
    if ! git -C "$REPO_DIR" stash push -u -m "$stash_label" >/dev/null 2>&1; then
      echo "[worker] Could not stash working-tree edits; skipping git reset --hard to avoid data loss (backup ref preserved)."
      return 0
    fi
  fi

  echo "[worker] Restoring branch in ${REPO_DIR} to pre-sync commit ${target_sha:0:10}..."
  git -C "$REPO_DIR" reset --hard "$target_sha" || true
  if [[ "$need_reinstall" -eq 1 ]]; then
    (
      # shellcheck disable=SC1090
      if [[ -f "${HOME}/.config/vite-plus/env" ]]; then
        source "${HOME}/.config/vite-plus/env"
      fi &&
      cd "$REPO_DIR" &&
      vp install --frozen-lockfile
    ) || true
  fi
}

sync_upstream_stable_tag() {
  echo "[worker] Syncing latest upstream stable tag in ${REPO_DIR}..."
  notify "T3 Code Upgrade" "Checking pingdotgg/t3code for latest stable tag..."

  local current_branch
  current_branch=$(git -C "$REPO_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
  if [[ -z "$current_branch" || ( "$current_branch" != custom/* && "$current_branch" != feat/* ) ]]; then
    echo "[worker] Refusing --sync-upstream on branch '${current_branch:-detached}'; expected custom/* or feat/*."
    notify "T3 Code Sync Aborted" "Switch repo to custom/daily before syncing."
    NOTIFIED=1
    exit 1
  fi

  local state_marker marker_path
  for state_marker in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD BISECT_LOG; do
    marker_path=$(git -C "$REPO_DIR" rev-parse --git-path "$state_marker" 2>/dev/null || true)
    if [[ -n "$marker_path" && -e "$marker_path" ]]; then
      echo "[worker] Git operation (${state_marker}) already in progress in ${REPO_DIR}."
      exit 1
    fi
  done

  if [[ -n "$(git -C "$REPO_DIR" status --porcelain)" ]]; then
    echo "[worker] Working tree in ${REPO_DIR} is not clean; aborting --sync-upstream."
    notify "T3 Code Sync Aborted" "Uncommitted files in t3code repo; kept current build."
    NOTIFIED=1
    exit 1
  fi

  if ! git -C "$REPO_DIR" fetch upstream 'refs/heads/*:refs/remotes/upstream/*' 'refs/tags/v*:refs/tags/v*' --force --prune; then
    echo "[worker] Failed to fetch upstream refs/tags from pingdotgg/t3code."
    notify "T3 Code Sync Failed" "Could not fetch pingdotgg/t3code; check network."
    NOTIFIED=1
    exit 1
  fi

  local latest_tag
  latest_tag=$(python3 - "$REPO_DIR" <<'PY'
import re, subprocess, sys
out = subprocess.check_output(["git", "-C", sys.argv[1], "tag", "-l", "v*"], text=True)
tags = []
for line in out.splitlines():
    s = line.strip()
    m = re.match(r"^v(\d+)\.(\d+)\.(\d+)$", s)
    if m:
        tags.append(((int(m.group(1)), int(m.group(2)), int(m.group(3))), s))
if not tags:
    print("")
    sys.exit(0)
tags.sort()
print(tags[-1][1])
PY
  )

  if [[ -z "$latest_tag" ]]; then
    echo "[worker] Could not resolve any stable vX.Y.Z tag in ${REPO_DIR}."
    notify "T3 Code Sync Failed" "No stable vX.Y.Z tag found in upstream."
    NOTIFIED=1
    exit 1
  fi

  if git -C "$REPO_DIR" merge-base --is-ancestor "$latest_tag" HEAD; then
    echo "[worker] Branch ${current_branch} already contains latest stable tag ${latest_tag}; skipping rebase."
    return 0
  fi

  local live_mig="" target_mig=""
  if [[ -f "${USERDATA_DIR}/statev2.sqlite" ]] && command -v sqlite3 >/dev/null 2>&1; then
    live_mig=$(sqlite3 -readonly "${USERDATA_DIR}/statev2.sqlite" \
      "SELECT MAX(migration_id) FROM effect_sql_migrations;" 2>/dev/null || true)
  fi
  target_mig=$(python3 - "$REPO_DIR" "$latest_tag" <<'PY'
import re, subprocess, sys
try:
    src = subprocess.check_output(
        ["git", "-C", sys.argv[1], "show", f"{sys.argv[2]}:apps/server/src/persistence/Migrations.ts"],
        text=True,
        stderr=subprocess.DEVNULL,
    )
except Exception:
    print("")
    sys.exit(0)
ids = [int(m.group(1)) for m in re.finditer(r'^\s*\[(\d+),\s*"', src, re.MULTILINE)]
print(max(ids) if ids else "")
PY
  )

  if [[ "$live_mig" =~ ^[0-9]+$ && "$target_mig" =~ ^[0-9]+$ ]] && (( target_mig < live_mig )); then
    echo "[worker] Target tag ${latest_tag} is at DB migration #${target_mig}, behind live DB migration #${live_mig}; refusing downgrade rebase."
    notify "T3 Code Sync Skipped" "${latest_tag} (#${target_mig}) is older than live DB (#${live_mig})."
    NOTIFIED=1
    exit 1
  fi

  local pre_sync_sha backup_ref oldest_custom old_base
  pre_sync_sha=$(git -C "$REPO_DIR" rev-parse HEAD)

  oldest_custom=$(python3 - "$REPO_DIR" <<'PY'
import re, subprocess, sys
repo = sys.argv[1]
tags_out = subprocess.check_output(["git", "-C", repo, "tag", "-l", "v*"], text=True)
exclusions = []
if subprocess.call(
    ["git", "-C", repo, "show-ref", "--verify", "--quiet", "refs/remotes/upstream/main"]
) == 0:
    exclusions.append("^refs/remotes/upstream/main")
for line in tags_out.splitlines():
    s = line.strip()
    if re.match(r"^v\d+\.\d+\.\d+$", s):
        exclusions.append(f"^refs/tags/{s}")
stdin_payload = "\n".join(["HEAD", *exclusions]) + "\n"
revs = subprocess.check_output(
    ["git", "-C", repo, "rev-list", "--first-parent", "--stdin"],
    input=stdin_payload,
    text=True,
).splitlines()
print(revs[-1] if revs else "")
PY
  )

  if [[ -z "$oldest_custom" ]]; then
    old_base="$pre_sync_sha"
  else
    old_base=$(git -C "$REPO_DIR" rev-parse "${oldest_custom}^")
  fi

  if ! git -C "$REPO_DIR" merge-base --is-ancestor "$old_base" "$latest_tag"; then
    echo "[worker] Target tag ${latest_tag} does not descend from current upstream base ${old_base:0:10}; skipping automatic rebase to avoid dropping commits."
    notify "T3 Code Sync Skipped" "${latest_tag} does not contain current base ${old_base:0:10}."
    NOTIFIED=1
    exit 1
  fi

  if [[ -n "$oldest_custom" ]]; then
    echo "[worker] Pre-checking conflict-free rebase of ${old_base:0:10}..${pre_sync_sha:0:10} onto ${latest_tag}..."
    if ! git -C "$REPO_DIR" merge-tree --write-tree --merge-base="$old_base" "$latest_tag" HEAD >/dev/null 2>&1; then
      echo "[worker] Conflict detected via git merge-tree when rebasing ${current_branch} onto ${latest_tag}; leaving repo untouched."
      notify "T3 Code Sync Conflict" "Conflicts with ${latest_tag}; branch kept untouched."
      NOTIFIED=1
      exit 1
    fi
  fi

  if [[ -n "$(git -C "$REPO_DIR" status --porcelain)" ]]; then
    echo "[worker] Working tree became dirty during fetch; aborting --sync-upstream without modifying repo."
    notify "T3 Code Sync Aborted" "Working tree changed during check; branch untouched."
    NOTIFIED=1
    exit 1
  fi

  backup_ref="refs/backups/pre-sync-${current_branch//\//-}-$(date '+%Y%m%d-%H%M%S')"
  git -C "$REPO_DIR" update-ref "$backup_ref" "$pre_sync_sha"
  echo "[worker] Saved pre-sync backup ref ${backup_ref} -> ${pre_sync_sha}"
  SYNC_RESTORE_SHA="$pre_sync_sha"

  if [[ -z "$oldest_custom" ]]; then
    echo "[worker] No custom commits above upstream; fast-forwarding ${current_branch} to ${latest_tag}..."
    if ! git -C "$REPO_DIR" merge --ff-only "$latest_tag"; then
      SYNC_RESTORE_SHA=""
      echo "[worker] Fast-forward to ${latest_tag} failed; branch kept at ${pre_sync_sha:0:10}."
      notify "T3 Code Sync Aborted" "Could not fast-forward ${current_branch} to ${latest_tag}."
      NOTIFIED=1
      exit 1
    fi
  else
    echo "[worker] Rebasing ${current_branch} onto ${latest_tag}..."
    notify "T3 Code Upgrade" "Rebasing ${current_branch} onto ${latest_tag}..."
    if ! git -C "$REPO_DIR" rebase --onto "$latest_tag" "$old_base"; then
      if is_git_rebase_active; then
        restore_synced_branch_safely
      else
        SYNC_RESTORE_SHA=""
      fi
      notify "T3 Code Sync Conflict" "Rebase onto ${latest_tag} failed; restored ${current_branch}."
      NOTIFIED=1
      exit 1
    fi
  fi

  local lockfile_changed=0
  if ! git -C "$REPO_DIR" diff --quiet "$pre_sync_sha" HEAD -- pnpm-lock.yaml pnpm-workspace.yaml package.json ':(glob)apps/**/package.json' ':(glob)packages/**/package.json'; then
    lockfile_changed=1
  fi

  echo "[worker] Running post-rebase verification gate against ${latest_tag}..."
  notify "T3 Code Upgrade" "Verifying rebased ${current_branch} on ${latest_tag}..."
  if ! (
    # shellcheck disable=SC1090
    if [[ -f "${HOME}/.config/vite-plus/env" ]]; then
      source "${HOME}/.config/vite-plus/env"
    fi &&
    export PATH="${HOME}/.cargo/bin:${PATH}" &&
    cd "$REPO_DIR" &&
    if [[ "$lockfile_changed" -eq 1 ]]; then
      echo "[worker] Workspace manifests changed; running vp install --frozen-lockfile..." &&
      vp install --frozen-lockfile
    fi &&
    vp run i18n:check &&
    vp run check:changed "$latest_tag"
  ); then
    SYNC_LOCKFILE_CHANGED="$lockfile_changed"
    echo "[worker] Post-rebase verification failed; restoring ${current_branch}..."
    restore_synced_branch_safely
    notify "T3 Code Sync Verification Failed" "Restored ${current_branch}; see upgrade.log."
    NOTIFIED=1
    exit 1
  fi

  SYNC_LOCKFILE_CHANGED="$lockfile_changed"
  echo "[worker] Synced and verified ${current_branch} onto ${latest_tag} (HEAD=$(git -C "$REPO_DIR" rev-parse --short=10 HEAD))."
}

cleanup() {
  local rc=$?
  if [[ -n "$MOUNT_POINT" && -d "$MOUNT_POINT" ]]; then
    hdiutil detach "$MOUNT_POINT" -quiet >/dev/null 2>&1 || true
  fi
  if [[ -n "$STAGING_DIR" && -d "$STAGING_DIR" ]]; then
    rm -rf "$STAGING_DIR" || true
  fi
  if [[ -n "$DOWNLOAD_DIR" && -d "$DOWNLOAD_DIR" ]]; then
    rm -rf "$DOWNLOAD_DIR" || true
  fi
  if [[ -n "$OFFICIAL_TMP_APP" && -d "$OFFICIAL_TMP_APP" ]]; then
    rm -rf "$OFFICIAL_TMP_APP" || true
  fi
  if [[ -n "$BUILD_MARKER" && -f "$BUILD_MARKER" ]]; then
    rm -f "$BUILD_MARKER" || true
  fi

  if [[ "$SUCCEEDED" -eq 0 ]]; then
    echo "[worker] Exiting with failure (rc=${rc}); verifying recovery..."
    if [[ "$QUIT_DONE" -eq 0 && -n "$SYNC_RESTORE_SHA" ]]; then
      restore_synced_branch_safely
    fi
    if [[ -n "$PREV_APP" && -d "$PREV_APP" && ! -d "$APP_PATH" ]]; then
      mv "$PREV_APP" "$APP_PATH" || true
      echo "[worker] Restored previous app from ${PREV_APP}."
    fi
    if [[ "$QUIT_DONE" -eq 1 && -d "$APP_PATH" ]]; then
      echo "[worker] Relaunching existing app after failure..."
      relaunch_app >/dev/null 2>&1 || true
    fi
    if [[ "$NOTIFIED" -eq 0 ]]; then
      notify "T3 Code Upgrade Failed" "See ${LOG_FILE} for details."
      NOTIFIED=1
    fi
  fi

  rm -rf "$LOCK_DIR" || true
  rm -f "$SELF_SCRIPT" || true
}
trap cleanup EXIT

echo "============================================================"
echo "[worker] Started $(date '+%Y-%m-%d %H:%M:%S') (mode=${MODE}, buildFirst=${BUILD_FIRST}, syncUpstream=${SYNC_UPSTREAM}, pid=$$)"

migrate_legacy_official_backup_if_needed

# 0. Pre-quit preparation (sync, build, or download) so T3 Code stays usable until ready.
if [[ "$MODE" == "install" && "$BUILD_FIRST" -eq 1 ]]; then
  if [[ "$SYNC_UPSTREAM" -eq 1 ]]; then
    sync_upstream_stable_tag
  fi
  BUILD_VER=""
  if command -v git >/dev/null 2>&1 && git -C "$REPO_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    mb=$(git -C "$REPO_DIR" merge-base HEAD upstream/main 2>/dev/null || git -C "$REPO_DIR" merge-base HEAD main 2>/dev/null || true)
    if [[ -n "$mb" ]]; then
      exact_tag=$(git -C "$REPO_DIR" describe --tags --exact-match --match 'v[0-9]*.[0-9]*.[0-9]*' --exclude '*-*' "$mb" 2>/dev/null || true)
      if [[ "$exact_tag" =~ ^v([0-9]+\.[0-9]+\.[0-9]+)$ ]]; then
        BUILD_VER="${BASH_REMATCH[1]}"
      fi
    fi
  fi
  echo "[worker] Building macOS ARM64 artifact in ${REPO_DIR}${BUILD_VER:+ (version=${BUILD_VER})}..."
  notify "T3 Code Upgrade" "Building custom ARM64 package${BUILD_VER:+ v${BUILD_VER}}..."
  BUILD_MARKER=$(mktemp "${LOCK_DIR}/build-marker.XXXXXX")
  (
    # shellcheck disable=SC1090
    if [[ -f "${HOME}/.config/vite-plus/env" ]]; then
      source "${HOME}/.config/vite-plus/env"
    fi &&
    export PATH="${HOME}/.cargo/bin:${PATH}" &&
    if [[ -n "$BUILD_VER" ]]; then
      export T3CODE_DESKTOP_VERSION="$BUILD_VER"
    fi &&
    cd "$REPO_DIR" &&
    vp run dist:desktop:artifact --platform mac --target zip --arch arm64
  )
  zip_file=$(ls -t "${REPO_DIR}/release"/T3-Code-*-arm64.zip 2>/dev/null | head -n 1 || true)
  dmg_file=$(ls -t "${REPO_DIR}/release"/T3-Code-*-arm64.dmg 2>/dev/null | head -n 1 || true)
  if [[ -n "$zip_file" && "$zip_file" -ot "$BUILD_MARKER" ]]; then
    zip_file=""
  fi
  if [[ -n "$dmg_file" && "$dmg_file" -ot "$BUILD_MARKER" ]]; then
    dmg_file=""
  fi
  rm -f "$BUILD_MARKER" || true
  BUILD_MARKER=""
  if [[ -n "$zip_file" && -f "$zip_file" ]]; then
    ARTIFACT_KIND="zip"
    ARTIFACT_PATH="$zip_file"
  elif [[ -n "$dmg_file" && -f "$dmg_file" ]]; then
    ARTIFACT_KIND="dmg"
    ARTIFACT_PATH="$dmg_file"
  else
    echo "[worker] Build finished but no fresh ARM64 artifact was produced in ${REPO_DIR}/release."
    exit 1
  fi
  echo "[worker] Built artifact (${ARTIFACT_KIND}): ${ARTIFACT_PATH}"
elif [[ "$MODE" == "official" ]]; then
  DOWNLOAD_DIR=$(mktemp -d "${HOME}/Library/Caches/t3code-local-upgrade/dl.XXXXXX")
  ARTIFACT_PATH="${DOWNLOAD_DIR}/${OFFICIAL_ASSET_NAME}"
  echo "[worker] Downloading official release ${OFFICIAL_TAG} from ${OFFICIAL_URL}..."
  notify "T3 Code Upgrade" "Downloading official release ${OFFICIAL_TAG}..."
  curl -fL --retry 2 --connect-timeout 20 -o "$ARTIFACT_PATH" "$OFFICIAL_URL"
  echo "[worker] Downloaded ${ARTIFACT_PATH} ($(ls -lh "$ARTIFACT_PATH" | awk '{print $5}'))."
fi

# Pre-stage & verify target app BEFORE quitting T3 Code.
STAGING_DIR="/Applications/.T3-Code-staging-$$"
mkdir -p "$STAGING_DIR"

if [[ "$MODE" == "rollback" ]]; then
  echo "[worker] Staging official backup from ${OFFICIAL_BACKUP_APP}..."
  ditto "$OFFICIAL_BACKUP_APP" "${STAGING_DIR}/${APP_NAME}"
elif [[ "$ARTIFACT_KIND" == "zip" ]]; then
  echo "[worker] Extracting ${ARTIFACT_PATH}..."
  ditto -xk "$ARTIFACT_PATH" "$STAGING_DIR"
else
  echo "[worker] Mounting ${ARTIFACT_PATH}..."
  MOUNT_POINT=$(mktemp -d "${HOME}/Library/Caches/t3code-local-upgrade/dmg.XXXXXX")
  hdiutil attach "$ARTIFACT_PATH" -nobrowse -readonly -mountpoint "$MOUNT_POINT" -quiet
  ditto "${MOUNT_POINT}/${APP_NAME}" "${STAGING_DIR}/${APP_NAME}"
  hdiutil detach "$MOUNT_POINT" -quiet
  MOUNT_POINT=""
fi

STAGED_APP="${STAGING_DIR}/${APP_NAME}"
if [[ ! -d "$STAGED_APP" || ! -f "${STAGED_APP}/Contents/Info.plist" ]]; then
  echo "[worker] Staged app missing or invalid at ${STAGED_APP}."
  exit 1
fi

if [[ "$MODE" == "official" || "$MODE" == "rollback" ]]; then
  echo "[worker] Verifying official Apple code signature on staged app..."
  staged_sig=$(codesign -dv "$STAGED_APP" 2>&1 || true)
  if [[ "$staged_sig" != *"TeamIdentifier=${OFFICIAL_TEAM_ID}"* ]]; then
    echo "[worker] Official signature verification failed: expected TeamIdentifier=${OFFICIAL_TEAM_ID}."
    exit 1
  fi
  codesign --verify --deep --strict "$STAGED_APP"
  xattr -d com.apple.quarantine "$STAGED_APP" >/dev/null 2>&1 || true
fi

# Give caller process time to flush IPC response before requesting quit.
sleep 1

# 1. Gracefully quit T3 Code (Beta) and wait for both app + bundled backend to exit.
if [[ -n "$(find_running_app_pids)" ]]; then
  echo "[worker] Requesting graceful quit of ${APP_NAME} (PIDs: $(find_running_app_pids | tr '\n' ' '))..."
  osascript -e 'tell application "T3 Code (Beta)" to quit' >/dev/null 2>&1 || true
  waited=0
  while [[ -n "$(find_running_app_pids)" ]]; do
    if (( waited >= 30 )); then
      echo "[worker] Timed out waiting for T3 Code to exit cleanly (30s). Remaining PIDs: $(find_running_app_pids | tr '\n' ' ')"
      notify "T3 Code Upgrade Cancelled" "Please quit T3 Code manually and retry."
      NOTIFIED=1
      exit 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
  QUIT_DONE=1
  echo "[worker] T3 Code exited cleanly after ${waited}s."
  sleep 1
fi

# 2. Cold backup ~/.t3/userdata (prune only timestamped automatic backups).
if [[ "$SKIP_BACKUP" -eq 0 && -d "$USERDATA_DIR" ]]; then
  STAMP=$(date '+%Y%m%d-%H%M%S')
  BACKUP_DIR="${USERDATA_DIR}.bak-${STAMP}"
  echo "[worker] Cold-backing up ${USERDATA_DIR} -> ${BACKUP_DIR}..."
  cp -a "$USERDATA_DIR" "$BACKUP_DIR"
  old_backups=$(ls -dt "${USERDATA_DIR}".bak-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9] 2>/dev/null | tail -n +"$((MAX_USERDATA_BACKUPS + 1))" || true)
  if [[ -n "$old_backups" ]]; then
    while IFS= read -r old_dir; do
      [[ -n "$old_dir" && -d "$old_dir" ]] && rm -rf "$old_dir"
    done <<<"$old_backups"
  fi
fi

# 3. Preserve official signed app atomically once in ~/.t3/official-backup/ before custom install.
if [[ "$MODE" == "install" && -d "$APP_PATH" ]]; then
  need_official_backup=0
  if [[ ! -d "$OFFICIAL_BACKUP_APP" ]]; then
    need_official_backup=1
  else
    backup_sig=$(codesign -dv "$OFFICIAL_BACKUP_APP" 2>&1 || true)
    if [[ "$backup_sig" != *"TeamIdentifier=${OFFICIAL_TEAM_ID}"* ]]; then
      rm -rf "$OFFICIAL_BACKUP_APP"
      need_official_backup=1
    fi
  fi
  current_sig=$(codesign -dv "$APP_PATH" 2>&1 || true)
  if [[ "$need_official_backup" -eq 1 && "$current_sig" == *"TeamIdentifier=${OFFICIAL_TEAM_ID}"* ]]; then
    ensure_official_backup_dir
    echo "[worker] Atomically backing up official signed app to ${OFFICIAL_BACKUP_APP}..."
    OFFICIAL_TMP_APP="${OFFICIAL_BACKUP_DIR}/.T3-Code-official-tmp-$$.app"
    ditto "$APP_PATH" "$OFFICIAL_TMP_APP"
    codesign --verify --deep --strict "$OFFICIAL_TMP_APP"
    mv "$OFFICIAL_TMP_APP" "$OFFICIAL_BACKUP_APP"
    OFFICIAL_TMP_APP=""
  fi
fi

# 4. Atomic swap
if [[ -d "$APP_PATH" ]]; then
  PREV_APP="/Applications/.T3-Code-prev-$$.app"
  mv "$APP_PATH" "$PREV_APP"
fi

mv "$STAGED_APP" "$APP_PATH"

if [[ "$MODE" == "install" ]]; then
  xattr -cr "$APP_PATH" || true
fi

if [[ -n "$PREV_APP" && -d "$PREV_APP" ]]; then
  rm -rf "$PREV_APP"
  PREV_APP=""
fi

# 5. Record installed state & relaunch T3 Code
python3 - "$MODE" "$REPO_DIR" "$OFFICIAL_TAG" "$HOME/Library/Caches/t3code-local-upgrade/installed-state.json" <<'PY' || true
import datetime, json, os, subprocess, sys, tempfile
mode, repo_dir, official_tag, state_path = sys.argv[1:]
now_iso = datetime.datetime.now().astimezone().replace(microsecond=0).isoformat()
payload = {"installedAt": now_iso, "installedKind": "custom" if mode == "install" else "official"}
if mode == "install" and repo_dir and os.path.isdir(os.path.join(repo_dir, ".git")):
    try:
        head_sha = subprocess.check_output(["git", "-C", repo_dir, "rev-parse", "--short=10", "HEAD"], text=True).strip()
        branch = subprocess.check_output(["git", "-C", repo_dir, "symbolic-ref", "--quiet", "--short", "HEAD"], text=True).strip()
        mb = subprocess.check_output(["git", "-C", repo_dir, "merge-base", "HEAD", "upstream/main"], text=True, stderr=subprocess.DEVNULL).strip()
        base_tag = subprocess.check_output(["git", "-C", repo_dir, "describe", "--tags", "--match", "v[0-9]*.[0-9]*.[0-9]*", "--exclude", "*-*", mb], text=True, stderr=subprocess.DEVNULL).strip()
        subjects = subprocess.check_output(["git", "-C", repo_dir, "log", "--reverse", "--format=%s", f"{mb}..HEAD"], text=True).splitlines()
        payload.update({
            "installedCommit": head_sha,
            "installedBranch": branch,
            "installedBaseTag": base_tag,
            "installedPatchSubjects": [s for s in subjects if s.strip()],
        })
    except Exception:
        pass
elif official_tag:
    payload.update({"installedBaseTag": official_tag, "installedPatchSubjects": []})
os.makedirs(os.path.dirname(state_path), exist_ok=True)
fd, tmp = tempfile.mkstemp(prefix=".installed-state.", dir=os.path.dirname(state_path))
with os.fdopen(fd, "w", encoding="utf-8") as fh:
    json.dump(payload, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
os.replace(tmp, state_path)
PY

echo "[worker] Relaunching ${APP_PATH}..."
relaunch_app
SUCCEEDED=1
echo "[worker] Completed successfully at $(date '+%Y-%m-%d %H:%M:%S')."

if [[ "$MODE" == "rollback" ]]; then
  notify "T3 Code Rolled Back" "Restored official app and relaunched."
elif [[ "$MODE" == "official" ]]; then
  notify "T3 Code Upgraded" "Installed official release ${OFFICIAL_TAG} and relaunched."
else
  notify "T3 Code Upgraded" "Installed custom build and relaunched."
fi
NOTIFIED=1
WORKER_EOF

echo "[upgrade] Launching detached installer worker (log: ${LOG_FILE})..."
if command -v python3 >/dev/null 2>&1; then
  python3 - "$LOG_FILE" "${LOCK_DIR}/pid" "$WORKER_SCRIPT" \
    "$MODE" \
    "$APP_NAME" \
    "$APP_PATH" \
    "$OFFICIAL_BACKUP_DIR" \
    "$OFFICIAL_BACKUP_APP" \
    "$LEGACY_OFFICIAL_BACKUP_APP" \
    "$OFFICIAL_TEAM_ID" \
    "$USERDATA_DIR" \
    "$MAX_USERDATA_BACKUPS" \
    "$SKIP_BACKUP" \
    "$BUILD_FIRST" \
    "$SYNC_UPSTREAM" \
    "$REPO_DIR" \
    "$ARTIFACT_KIND" \
    "$ARTIFACT_PATH" \
    "$OFFICIAL_URL" \
    "$OFFICIAL_ASSET_NAME" \
    "$OFFICIAL_TAG" \
    "$LOCK_DIR" \
    "$LOG_FILE" \
    "$WORKER_SCRIPT" <<'PY'
import subprocess, sys
log_path = sys.argv[1]
pid_path = sys.argv[2]
cmd = ["/bin/bash", *sys.argv[3:]]
with open(log_path, "ab") as log_file:
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=log_file,
        stderr=subprocess.STDOUT,
        start_new_session=True,
        close_fds=True,
    )
with open(pid_path, "w", encoding="utf-8") as pid_file:
    pid_file.write(f"{proc.pid}\n")
PY
else
  nohup /bin/bash "$WORKER_SCRIPT" \
    "$MODE" \
    "$APP_NAME" \
    "$APP_PATH" \
    "$OFFICIAL_BACKUP_DIR" \
    "$OFFICIAL_BACKUP_APP" \
    "$LEGACY_OFFICIAL_BACKUP_APP" \
    "$OFFICIAL_TEAM_ID" \
    "$USERDATA_DIR" \
    "$MAX_USERDATA_BACKUPS" \
    "$SKIP_BACKUP" \
    "$BUILD_FIRST" \
    "$SYNC_UPSTREAM" \
    "$REPO_DIR" \
    "$ARTIFACT_KIND" \
    "$ARTIFACT_PATH" \
    "$OFFICIAL_URL" \
    "$OFFICIAL_ASSET_NAME" \
    "$OFFICIAL_TAG" \
    "$LOCK_DIR" \
    "$LOG_FILE" \
    "$WORKER_SCRIPT" \
    </dev/null >>"$LOG_FILE" 2>&1 &
  printf '%s\n' "$!" >"${LOCK_DIR}/pid"
  disown || true
fi
trap - ERR
