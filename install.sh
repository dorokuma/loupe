#!/usr/bin/env bash
# install.sh — install / uninstall the Loupe mod into Herdr's config directory.
#
# ZERO Node.js dependency: the JSON AST patching and the publish transaction run
# on the system's python3, so this works on a fresh macOS/Linux box that has
# never installed Node.
#
# Two modes, picked automatically:
#   local   run from a clone or an unpacked release: the script sits next to
#           mods/loupe, and that tree is what gets installed.
#   remote  piped into bash (curl -fsSL https://dorokuma.github.io/loupe | bash):
#           there is no tree beside the script, so the release archive is
#           downloaded from GitHub, its SHA-256 verified, and only then unpacked.
#
# Safety: every config edit is staged, validated, and published through a
# journaled transaction that rolls back in reverse order on any failure. Config
# files are read through lstat (FIFO/symlink/dir refused), their permission bits
# are preserved, and a semantically unchanged file is never rewritten.
set -euo pipefail
umask 077

# Local mode only when this script is a real file sitting in a checkout; a piped
# install (curl | bash, cat install.sh | bash) always resolves the release.
SRC_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true)"
fi
MOD_NAME="loupe"
MANIFEST_REL="data/loupe/install-manifest.json"
RELEASE_BASE="${LOUPE_RELEASE_BASE:-https://github.com/dorokuma/loupe/releases}"

# ---------------------------------------------------------------- target dir --
if [ -n "${HERDR_APP_HOME:-}" ]; then
  HERDR_HOME="$HERDR_APP_HOME"
elif [ -n "${XDG_CONFIG_HOME:-}" ]; then
  HERDR_HOME="$XDG_CONFIG_HOME/herdr-app"
else
  if [ -z "${HOME:-}" ] || [ "${HOME:-}" = "/" ]; then
    echo "install.sh: HOME is unset or '/' and neither HERDR_APP_HOME nor XDG_CONFIG_HOME is set." >&2
    echo "Refusing to install into '/.config/herdr-app': set HOME or HERDR_APP_HOME and run again." >&2
    exit 1
  fi
  HERDR_HOME="$HOME/.config/herdr-app"
fi
case "$HERDR_HOME" in
  ""|"/")
    echo "install.sh: refusing to install into '${HERDR_HOME:-<empty>}'." >&2
    exit 1 ;;
esac

ACTION="install"
while [ $# -gt 0 ]; do
  case "$1" in
    --uninstall) ACTION="uninstall" ;;
    -h|--help)
      echo "Usage: $0 [--uninstall]"
      echo "  HERDR_APP_HOME=<dir> overrides the install target (default: ~/.config/herdr-app)."
      echo "  LOUPE_VERSION=X.Y.Z pins the release instead of resolving releases/latest."
      exit 0 ;;
    *) echo "install.sh: unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

if ! command -v python3 >/dev/null 2>&1; then
  echo "install.sh: python3 is required (the installer patches JSON with it, not Node)." >&2
  exit 1
fi

# ------------------------------------------------------------ source tree --
TMP_DIR=""
# Every stage dir this script creates is recorded here so the EXIT trap can
# reap it on ANY path: FIFO / invalid JSON / preflight failure / normal
# rollback. IV_KEEP_STAGE=1 is the sole opt-out, and it is held for the WHOLE
# transaction window (set before run_transaction, released only by a confirmed
# exit 0/1) so a signal cannot delete the only backup.
# A Bash ARRAY keeps paths with spaces / glob metacharacters intact: quote
# every expansion below (never `for d in $STAGE_DIRS`, which would split and
# glob and could feed a wrong path to `rm -rf`).
STAGE_DIRS=()
cleanup_tmp() {
  [ -z "$TMP_DIR" ] || rm -rf -- "$TMP_DIR"
  local d
  for d in "${STAGE_DIRS[@]}"; do
    [ -z "$d" ] && continue
    if [ "${IV_KEEP_STAGE:-0}" = "1" ]; then
      # NEVER reap a stage that may hold the only copy of the old mod/config:
      # the transaction was interrupted by a signal or its rollback did not
      # confirm, so print where the backups are instead of deleting them.
      [ -d "$d" ] && echo "install.sh: KEPT stage for manual recovery: $d (old mod/config backups: $d/backup)" >&2
    else
      rm -rf -- "$d"
    fi
  done
}
trap cleanup_tmp EXIT INT TERM
# Register every stage path at creation time (call directly, no subshell).
remember_stage() {
  STAGE_DIRS+=("$1")
}

if [ -n "$SRC_DIR" ] && [ -d "$SRC_DIR/mods/$MOD_NAME" ]; then
  MOD_SRC="$SRC_DIR/mods/$MOD_NAME"
else
  # remote bootstrap: download + verify + unpack, nothing is touched before the
  # checksum passes.
  command -v curl >/dev/null 2>&1 || { echo "install.sh: curl is needed to download the release, and is not on PATH." >&2; exit 1; }
  CURL_PROTO_ARGS=()
  case "$RELEASE_BASE" in https://*) CURL_PROTO_ARGS=(--proto =https --proto-redir =https) ;; esac
  V="${LOUPE_VERSION:-}"
  if [ -z "$V" ]; then
    LATEST="$(curl -fsSLI ${CURL_PROTO_ARGS[@]+"${CURL_PROTO_ARGS[@]}"} -o /dev/null -w '%{url_effective}' --max-time 30 -- "$RELEASE_BASE/latest" 2>/dev/null || true)"
    case "$LATEST" in */tag/v*) V="${LATEST##*/tag/v}" ;; esac
  fi
  if ! [[ "$V" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "install.sh: could not resolve a valid release version (got '${V}')." >&2
    echo "Set LOUPE_VERSION=X.Y.Z and run again." >&2
    exit 1
  fi
  get() { local n=0; until curl -fsSL ${CURL_PROTO_ARGS[@]+"${CURL_PROTO_ARGS[@]}"} --max-time "$1" -o "$2" -- "$3"; do n=$((n+1)); [ "$n" -lt 3 ] || return 1; sleep 2; done; }
  TMP_DIR="$(mktemp -d)"
  TARBALL_URL="$RELEASE_BASE/download/v${V}/loupe-${V}.tar.gz"
  if ! get 120 "$TMP_DIR/pkg.tgz" "$TARBALL_URL" || ! get 30 "$TMP_DIR/pkg.sha256" "$TARBALL_URL.sha256"; then
    echo "install.sh: download failed: $TARBALL_URL (or its .sha256)" >&2
    exit 1
  fi
  WANT="$(awk '{print $1; exit}' "$TMP_DIR/pkg.sha256" | tr -d '[:space:]' | tr 'A-F' 'a-f')"
  if command -v sha256sum >/dev/null 2>&1; then
    GOT="$(sha256sum "$TMP_DIR/pkg.tgz" | cut -d' ' -f1 | tr 'A-F' 'a-f')"
  else
    GOT="$(shasum -a 256 "$TMP_DIR/pkg.tgz" | cut -d' ' -f1 | tr 'A-F' 'a-f')"
  fi
  if [ -z "$WANT" ] || [ "$WANT" != "$GOT" ]; then
    echo "install.sh: checksum mismatch for loupe-${V}.tar.gz" >&2
    echo "  published: ${WANT:-<empty>}" >&2
    echo "  actual:    $GOT" >&2
    echo "Nothing was installed; refusing to unpack an archive that fails verification." >&2
    exit 1
  fi
  mkdir -p "$TMP_DIR/x"
  tar xzf "$TMP_DIR/pkg.tgz" -C "$TMP_DIR/x"
  MOD_SRC="$TMP_DIR/x/loupe-${V}/mods/$MOD_NAME"
  if [ ! -d "$MOD_SRC" ]; then
    echo "install.sh: the release is missing mods/$MOD_NAME; nothing was installed." >&2
    exit 1
  fi
fi

# WSL: this only reaches the Linux filesystem. A Herdr on the Windows host reads
# %USERPROFILE%\.config\herdr-app there — say so, but continue.
if [ -z "${HERDR_APP_HOME:-}" ] && { [ -n "${WSL_DISTRO_NAME:-}" ] || grep -qi microsoft /proc/version 2>/dev/null; }; then
  echo "install.sh: this looks like WSL. If your Herdr runs on the Windows host," >&2
  echo "install there instead: run install.ps1 in Windows PowerShell." >&2
  echo "(Continuing: this install is what a Herdr running inside WSL reads.)" >&2
fi

# ------------------------------------------------------------- herdr-app bin --
HERDR_APP_BIN=""
if command -v herdr-app >/dev/null 2>&1; then
  HERDR_APP_BIN="herdr-app"
else
  for c in "${HOME:-}/.local/bin/herdr-app" "/opt/homebrew/bin/herdr-app" "/usr/local/bin/herdr-app"; do
    if [ -x "$c" ]; then HERDR_APP_BIN="$c"; break; fi
  done
fi

fail() { echo "install.sh: $*" >&2; exit 1; }

# -------------------------------------------------- reload a running layout --
# A running herdr-app keeps the layout it loaded: writing layouts/Magpie.json
# alone leaves the person pressing Ctrl+Shift+I against the OLD tree ("no node
# loupe in the shown layout", terminal links stay plain) until they switch or
# restart. Ask the running window to reload Magpie — best effort, never a reason
# to fail an install: no window, another shown layout, or an older herdr-app all
# just mean "nothing to do".
reload_running_layout() {
  [ -n "${HERDR_APP_BIN:-}" ] || return 0
  # Stream stdout unchanged: command substitution would strip NUL bytes.
  # With pipefail, either a failed status or a rejected parse is non-fatal.
  if ! "$HERDR_APP_BIN" status 2>/dev/null | python3 -c 'import json,sys
def reject(name):
    raise ValueError("non-standard constant: " + name)
try:
    d = json.loads(sys.stdin.buffer.read().decode("utf-8", "strict"), parse_constant=reject)
except ValueError:
    sys.exit(1)
sys.exit(0 if isinstance(d, dict) and d.get("layout") == "Magpie" else 1)' >/dev/null 2>&1; then
    return 0
  fi
  if "$HERDR_APP_BIN" do layout.switch '{"name":"Magpie"}' >/dev/null 2>&1; then
    echo "Reloaded the running herdr-app layout (Magpie)."
  else
    echo "install.sh: could not reload the running herdr-app layout; switch layouts or restart Herdr if Loupe does not show up." >&2
  fi
}

# Handle a finished transaction by its exit status. The caller sets
# IV_KEEP_STAGE=1 BEFORE starting the transaction, so a SIGINT/SIGTERM that
# kills the python child mid-flight can never make the EXIT trap reap the stage
# that holds the only backup. Only a CONFIRMED state releases it:
#   0 = published -> IV_KEEP_STAGE=0, the caller finishes and cleans up
#   1 = publish failed and was rolled back cleanly -> IV_KEEP_STAGE=0, exit 1
#   3 = ROLLBACK FAILED -> the stage holds the only backups; keep it and
#       preserve the outer exit code 3
#   * = any other exit (crash, killed): the live state is unconfirmed, so keep
#       the stage as well and exit 1
tx_status() {
  local rc=$1
  shift
  case "$rc" in
    0)
      IV_KEEP_STAGE=0
      return 0 ;;
    1)
      # Rollback completed: the live tree is back to its pre-transaction state.
      IV_KEEP_STAGE=0
      echo "install.sh: $* (transaction exit $rc)" >&2
      exit 1 ;;
    3)
      echo "install.sh: transaction rollback FAILED (exit 3). Backup stage was KEPT for manual recovery." >&2
      exit 3 ;;
    *)
      echo "install.sh: $* (transaction exit $rc); live state unconfirmed, so the stage was KEPT for manual recovery." >&2
      exit 1 ;;
  esac
}

# --------------------------------------------------------------- transaction --
# Shared publish transaction (python3). argv: home stage. Reads stage/plan.json:
#   {"publish":[{op,rel,...}]}. Ops: writeFile(newFile), mkdir, swapDir(newDir),
#   removeDir. Backups live under stage/backup; a journal records the exact
#   phase each step reached so rollback reverses only what actually changed.
run_transaction() {
  # Capture the transaction exit code EXPLICITLY: callers use
  # `run_transaction || tx_status $?`, and inside a function on the left of
  # `||` Bash disables `set -e`. Without this capture the journal check below
  # would become the function's last statement and return 0 for ANY outcome,
  # silently reporting success for a transaction that failed (1), failed to
  # roll back (3) or crashed - deleting the only backups and switching the
  # layout anyway.
  local py_rc=0
  python3 - "$HERDR_HOME" "$stage" <<'PY' || py_rc=$?
import json, os, shutil, stat, sys

home, stage = sys.argv[1], sys.argv[2]
with open(os.path.join(stage, "plan.json"), "r", encoding="utf-8") as f:
    plan = json.load(f)
journal = os.path.join(stage, "journal.json")
backup_root = os.path.join(stage, "backup")
steps_done = []
inject = os.environ.get("LOUPE_TEST_FAIL_STEP", "")
# Test-only: the rollback of this rel is SKIPPED (so it fails for real and its
# backup stays in stage/backup) instead of merely appending a message after a
# complete restore. Used to prove the exit-3 "keep the stage" path end to end.
rb_fail = os.environ.get("LOUPE_TEST_ROLLBACK_FAIL", "")

def save_journal():
    with open(journal, "w", encoding="utf-8") as f:
        json.dump(steps_done, f)

def backup_path(rel):
    return os.path.join(backup_root, rel)

def write_private(path, data, mode=0o600):
    # Private from creation: never a 0644 window. fchmod sets the EXACT mode,
    # so the shell umask (077) cannot silently downgrade a preserved 0644.
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        os.write(fd, data)
        os.fchmod(fd, mode)
    finally:
        os.close(fd)

def lstat_or_absent(p):
    try:
        return os.lstat(p)
    except FileNotFoundError:
        return None

def publish_step(step):
    live = os.path.join(home, step["rel"])
    op = step["op"]
    if op == "writeFile":
        backup = backup_path(step["rel"])
        os.makedirs(os.path.dirname(backup), exist_ok=True)
        st = lstat_or_absent(live)
        if st is not None and not stat.S_ISREG(st.st_mode):
            raise RuntimeError("refusing to publish over a non-regular file (symlink?): " + step["rel"])
        orig_mode = None
        if st is not None:
            orig_mode = st.st_mode & 0o777
            with open(live, "rb") as f:
                orig = f.read()
            with open(step["newFile"], "rb") as f:
                incoming = f.read()
            if orig == incoming:
                # Byte-identical: nothing to publish and no journal step, so a
                # rollback for this rel is a no-op, not a destructive delete.
                write_private(backup + ".absent", b"", 0o600)
                return
            write_private(backup, orig, 0o600)
        else:
            write_private(backup + ".absent", b"", 0o600)
        os.makedirs(os.path.dirname(live), exist_ok=True)
        rec = dict(step)
        rec["phase"] = "backup-ready"
        rec["origMode"] = orig_mode
        steps_done.append(rec)
        save_journal()
        if inject == "before-write:" + step["rel"]:
            raise RuntimeError("INJECTED failure at before-write:" + step["rel"])
        tmp = os.path.join(os.path.dirname(live), "." + os.path.basename(live) + ".loupetmp-" + str(os.getpid()))
        try:
            pub_mode = orig_mode if orig_mode is not None else 0o600
            with open(step["newFile"], "rb") as f:
                payload = f.read()
            write_private(tmp, payload, pub_mode)
            os.replace(tmp, live)
            rec["phase"] = "written"
            save_journal()
        except BaseException:
            try:
                os.remove(tmp)
            except OSError:
                pass
            raise
        if inject == "after-write:" + step["rel"]:
            raise RuntimeError("INJECTED failure at after-write:" + step["rel"])
    elif op == "mkdir":
        os.makedirs(os.path.dirname(backup_path(step["rel"])), exist_ok=True)
        existed = os.path.isdir(live)
        write_private(backup_path(step["rel"] + (".existed" if existed else ".absent")), b"", 0o600)
        rec = dict(step)
        rec["phase"] = "backup-ready"
        rec["existedBefore"] = existed
        steps_done.append(rec)
        save_journal()
        if inject == "before-mkdir:" + step["rel"]:
            raise RuntimeError("INJECTED failure at before-mkdir:" + step["rel"])
        os.makedirs(live, exist_ok=True)
        rec["phase"] = "created"
        save_journal()
    elif op == "swapDir":
        backup = backup_path(step["rel"])
        os.makedirs(os.path.dirname(backup), exist_ok=True)
        rec = dict(step)
        rec["phase"] = "registered"
        rec["hadOld"] = os.path.isdir(live)
        steps_done.append(rec)
        save_journal()
        if inject == "before-move-old:" + step["rel"]:
            raise RuntimeError("INJECTED failure at before-move-old:" + step["rel"])
        if rec["hadOld"]:
            os.rename(live, backup)
        else:
            write_private(backup + ".absent", b"", 0o600)
        rec["phase"] = "moved-old"
        save_journal()
        os.rename(step["newDir"], live)
        rec["phase"] = "moved-new"
        save_journal()
    elif op == "removeDir":
        backup = backup_path(step["rel"])
        os.makedirs(os.path.dirname(backup), exist_ok=True)
        rec = dict(step)
        rec["phase"] = "registered"
        rec["hadOld"] = os.path.isdir(live)
        steps_done.append(rec)
        save_journal()
        if rec["hadOld"]:
            os.rename(live, backup)
        else:
            write_private(backup + ".absent", b"", 0o600)
        rec["phase"] = "removed"
        save_journal()
    else:
        raise RuntimeError("unknown publish op: " + op)

def restore_file(rel, backup, rec):
    live = os.path.join(home, rel)
    cur = lstat_or_absent(live)
    if cur is not None and not stat.S_ISREG(cur.st_mode):
        raise RuntimeError("refusing rollback over a non-regular file (symlink?): " + rel)
    tmp = os.path.join(os.path.dirname(live), "." + os.path.basename(live) + ".louperestore-" + str(os.getpid()))
    try:
        mode = rec.get("origMode") if rec.get("origMode") is not None else 0o600
        with open(backup, "rb") as f:
            data = f.read()
        write_private(tmp, data, mode)
        os.replace(tmp, live)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise

def rollback_step(step):
    live = os.path.join(home, step["rel"])
    backup = backup_path(step["rel"])
    op = step["op"]
    if op == "writeFile":
        if step.get("phase") != "written":
            return
        if os.path.exists(backup + ".absent"):
            if os.path.exists(live):
                os.remove(live)
        elif os.path.exists(backup):
            restore_file(step["rel"], backup, step)
        else:
            raise RuntimeError("backup missing for rollback: " + step["rel"])
    elif op == "mkdir":
        if step.get("phase") == "created" and step.get("existedBefore") is False and os.path.isdir(live):
            shutil.rmtree(live, ignore_errors=True)
    elif op == "swapDir":
        phase = step.get("phase")
        if phase in ("registered", "backup-ready"):
            return
        if phase == "moved-old":
            if os.path.isdir(backup):
                os.rename(backup, live)
            return
        if phase == "moved-new":
            if os.path.isdir(live):
                shutil.rmtree(live, ignore_errors=True)
            if os.path.isdir(backup):
                os.rename(backup, live)
            return
    elif op == "removeDir":
        if os.path.isdir(backup):
            if os.path.isdir(live):
                shutil.rmtree(live, ignore_errors=True)
            os.rename(backup, live)

try:
    for step in plan["publish"]:
        publish_step(step)
    if inject == "AFTER_PUBLISH":
        raise RuntimeError("INJECTED failure after all publish steps")
# ONLY an ordinary error rolls back and exits 1 (clean) or 3 (rollback failed).
# KeyboardInterrupt is a BaseException on purpose: a SIGINT/SIGTERM must NOT be
# turned into a "clean rollback" exit 1 that lets the caller reap the stage —
# after a swapDir the old mod already sits in stage/backup, and a rollback that
# skips it would leave the parent deleting the only backup. It escapes, the
# interpreter dies by SIGINT (status 130), and tx_status keeps the stage.
except Exception as e:
    errors = []
    for s in reversed(steps_done):
        if rb_fail and s["rel"] == rb_fail:
            # Test-only: the rollback of this step really fails — it is SKIPPED,
            # so the backup it would have restored stays under stage/backup.
            errors.append(s["rel"] + ": INJECTED rollback failure (step skipped)")
            continue
        try:
            rollback_step(s)
        except BaseException as re:
            errors.append(s["rel"] + ": " + str(re))
    if errors:
        sys.stderr.write("ROLLBACK FAILED (manual intervention required): " + "; ".join(errors) + "\n")
        sys.stderr.write("BACKUP KEPT at: " + backup_root + "  (restore entries manually)\n")
        sys.exit(3)
    sys.stderr.write("publish failed, rolled back in reverse order: " + str(e) + "\n")
    sys.exit(1)
print("transaction complete: %d step(s)" % len(plan["publish"]))
PY
  # A FAILED transaction (py_rc != 0) is authoritative on its own: never read
  # the journal and never swallow the code. tx_status maps the code (1 = clean
  # rollback, 3 = rollback failed with backups kept, anything else = unconfirmed
  # state); the stage-keep contract depends on this return being exact.
  if [ "$py_rc" -ne 0 ]; then
    CONFIG_WRITTEN=0
    return "$py_rc"
  fi
  # Publish CONFIRMED (py_rc == 0): the journal now decides WHICH config files
  # actually changed. The
  # planner only stages a file it rewrote, but a byte-identical live config is
  # skipped at publish time (no journal step), so the staged file alone is NOT
  # proof the config changed - two concurrent installs with the same plan would
  # both believe the config was modified and fire a redundant layout.switch.
  # The journal is the authority: a writeFile step reached phase "written".
  CONFIG_WRITTEN=0
  if [ -f "$stage/journal.json" ]; then
    if python3 - "$stage/journal.json" <<'JEND'
import json, sys
j = json.load(open(sys.argv[1], encoding="utf-8"))
sys.exit(0 if any(s.get("rel") in ("layouts/Magpie.json", "keys.json")
                  and s.get("phase") == "written" for s in j) else 1)
JEND
    then CONFIG_WRITTEN=1; fi
  fi
  return 0
}

# --------------------------------------------------------------- uninstall --
do_uninstall() {
  echo "Uninstalling $MOD_NAME from $HERDR_HOME ..."
  stage="$HERDR_HOME/mods/.loupe-stage-$$-$RANDOM"
  remember_stage "$stage"
  mkdir -p "$stage" || fail "failed to create staging dir"
  python3 - "$HERDR_HOME" "$stage" <<'PY' || fail "uninstall planning failed (configs unchanged)"
import json, os, stat, sys

home, stage = sys.argv[1], sys.argv[2]
ID = "loupe"
LAYOUT = "layouts/Magpie.json"
KEYS = "keys.json"
MANIFEST = "data/loupe/install-manifest.json"
ALLOWED_CONTAINERS = ("sheet", "work-body")

def abs_path(rel):
    return os.path.join(home, rel)

def write_private(path, data, mode=0o600):
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        os.write(fd, data)
        os.fchmod(fd, mode)
    finally:
        os.close(fd)

def read_json(rel, fallback):
    p = abs_path(rel)
    try:
        st = os.lstat(p)
    except FileNotFoundError:
        return fallback
    if not stat.S_ISREG(st.st_mode):
        raise RuntimeError("refusing to read non-regular config: " + rel)
    with open(p, "r", encoding="utf-8") as f:
        raw = f.read()
    try:
        return json.loads(raw)
    except Exception as e:
        raise RuntimeError("invalid JSON: " + rel + ": " + str(e))

def deep_equal(a, b):
    if a is b:
        return True
    if type(a) is not type(b):
        return False
    if isinstance(a, list):
        return len(a) == len(b) and all(deep_equal(x, y) for x, y in zip(a, b))
    if isinstance(a, dict):
        if set(a.keys()) != set(b.keys()):
            return False
        return all(deep_equal(a[k], b[k]) for k in a)
    return a == b

def find_container(obj, cid):
    found = [None]
    def walk(n):
        if not isinstance(n, dict):
            return
        if n.get("id") == cid and isinstance(n.get("children"), list):
            found[0] = n
        if isinstance(n.get("children"), list):
            for c in n["children"]:
                walk(c)
        else:
            for v in n.values():
                if isinstance(v, dict):
                    walk(v)
    walk(obj)
    return found[0]

def collect_id_candidates(obj):
    out = []
    for cid in ALLOWED_CONTAINERS:
        c = find_container(obj, cid)
        if not c or not isinstance(c.get("children"), list):
            continue
        for i, n in enumerate(c["children"]):
            if isinstance(n, dict) and n.get("id") == ID:
                out.append({"containerId": cid, "index": i, "node": n})
    return out

def make_block(bare):
    b = {"id": ID, "type": "block", "hidden": False, "size": {"px": 340}, "min": 240, "max": 760, "content": {"mod": ID}}
    if bare:
        b["content"]["props"] = {"bare": True}
    return b

def is_canonical_node(node, container_id):
    return isinstance(node, dict) and deep_equal(node, make_block(container_id == "sheet"))

# ---- persistent Loupe trigger (sidebar-footer embedding) ----
FOOTER_ID = "sidebar-footer"
ROW_ID = "loupe-footer-row"

def find_child_by_id(obj, node_id):
    """First node with the given id inside the REAL layout tree: start ONLY
    from a supported layout root - the top-level object itself when it carries
    a `children` array, else its `root` wrapper - and recurse ONLY along
    layout nodes' `children` arrays. Arbitrary fields (content, props,
    options, ...) and unrelated lists are NEVER traversed, so mod custom data
    such as a `content.props.children` list can never be mistaken for a real
    layout node. Returns (children_list, index, node) or None."""
    root = None
    if isinstance(obj, dict):
        if isinstance(obj.get("children"), list):
            root = obj
        elif isinstance(obj.get("root"), dict) and isinstance(obj["root"].get("children"), list):
            root = obj["root"]
    if root is None:
        return None
    found = [None]
    def walk(n):
        if found[0] is not None or not isinstance(n, dict):
            return
        kids = n.get("children")
        if not isinstance(kids, list):
            return
        for i, c in enumerate(kids):
            if isinstance(c, dict) and c.get("id") == node_id:
                found[0] = (kids, i, c)
                return
            walk(c)
    walk(root)
    return found[0]

def is_loupe_row(node):
    """The trigger row we wrap the footer into: a `row` with children."""
    return isinstance(node, dict) and node.get("type") == "row" and isinstance(node.get("children"), list)

def owned_footer(footer):
    """True only when the manifest explicitly records our structured footer
    ownership (rowId + triggerId). Without that record we never touch any
    node: user content is left exactly as it is."""
    return (isinstance(footer, dict)
            and footer.get("rowId") == ROW_ID
            and isinstance(footer.get("triggerId"), str) and bool(footer.get("triggerId")))

def migrate(raw):
    m = raw if isinstance(raw, dict) else {}
    if int(m.get("version", 0) or 0) >= 3:
        return m
    out = {
        "version": 3, "mod": ID,
        "linkHandler": ID if (m.get("addedLinkHandler") is True or m.get("linkHandler") == ID) else None,
        "blocks": list(m.get("blocks") or []),
        "keys": list(m.get("keys") or []),
        "installedAt": m.get("installedAt"), "updatedAt": m.get("updatedAt"),
    }
    if m.get("addedBlockId") == ID and not out["blocks"]:
        live = read_json(LAYOUT, None)
        if live:
            cands = collect_id_candidates(live)
            if len(cands) == 1 and is_canonical_node(cands[0]["node"], cands[0]["containerId"]):
                out["blocks"].append(cands[0])
    if m.get("addedKey") == "ctrl-shift-i" and not out["keys"]:
        out["keys"].append({"key": "ctrl-shift-i", "value": "layout.toggle:" + ID})
    return out

manifest = migrate(read_json(MANIFEST, {}))
publish = []

layout = read_json(LAYOUT, None)
if layout:
    before = json.dumps(layout, sort_keys=True)
    if manifest.get("linkHandler") == ID and isinstance(layout.get("link_handlers"), list):
        if ID in layout["link_handlers"]:
            layout["link_handlers"].remove(ID)
        if not layout["link_handlers"]:
            del layout["link_handlers"]
    cands = collect_id_candidates(layout)
    blocks = [b for b in (manifest.get("blocks") or [])
              if isinstance(b, dict) and b.get("containerId") in ALLOWED_CONTAINERS and isinstance(b.get("index"), int)]
    if len(cands) == 1 and len(blocks) == 1:
        b, c = blocks[0], cands[0]
        if (c["containerId"] == b["containerId"] and c["index"] == b["index"]
                and is_canonical_node(c["node"], c["containerId"]) and deep_equal(c["node"], b.get("node"))):
            container = find_container(layout, b["containerId"])
            if container:
                del container["children"][b["index"]]
    # Unwrap the persistent trigger row using the manifest's STRUCTURED
    # ownership (rowId/triggerId/wrappedId/origSize). Without that record we
    # never touch the row. We remove only our own trigger node; the row is
    # unwrapped and the footer restored in place with its recorded original
    # size ONLY when nothing conflicts: exactly the wrapped footer remains,
    # the row still has the exact shape the installer wrote (id/type/size/
    # children, size px 32), and the footer's size is still the weight-1 flex
    # we set. Any deviation (a same-row control, a resized row, an edited
    # footer size) means the user owns the row now: keep it and its edits and
    # remove ONLY our own trigger.
    footer = manifest.get("footer") if isinstance(manifest.get("footer"), dict) else {}
    row_ref = find_child_by_id(layout, ROW_ID)
    if owned_footer(footer) and row_ref is not None and is_loupe_row(row_ref[2]):
        parent_kids, row_idx, row = row_ref
        kids = row["children"]
        trigger_id = footer["triggerId"]
        wrapped_id = footer.get("wrappedId") if isinstance(footer.get("wrappedId"), str) and footer.get("wrappedId") else FOOTER_ID
        remaining = [k for k in kids
                     if not (isinstance(k, dict) and k.get("id") == trigger_id
                             and isinstance(k.get("content"), dict) and k["content"].get("mod") == ID)]
        if len(remaining) != len(kids):
            pristine = (len(remaining) == 1 and isinstance(remaining[0], dict)
                        and remaining[0].get("id") == wrapped_id
                        and deep_equal(remaining[0].get("size"), {"weight": 1})
                        and set(row.keys()) == {"id", "type", "size", "children"}
                        and deep_equal(row.get("size"), {"px": 32}))
            if pristine:
                node = json.loads(json.dumps(remaining[0]))
                orig_size = footer.get("origSize")
                if orig_size is not None:
                    node["size"] = orig_size
                elif "size" in node:
                    del node["size"]
                parent_kids[row_idx] = node
            else:
                kids[:] = remaining
    if json.dumps(layout, sort_keys=True) != before:
        out = os.path.join(stage, "new", LAYOUT)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        write_private(out, (json.dumps(layout, indent=2) + "\n").encode("utf-8"), 0o600)
        publish.append({"op": "writeFile", "rel": LAYOUT, "newFile": out})

keys = read_json(KEYS, None)
if keys:
    before = json.dumps(keys, sort_keys=True)
    glob = keys.get("global") if isinstance(keys.get("global"), dict) else {}
    for k in (manifest.get("keys") or []):
        if (isinstance(k, dict) and k.get("key") == "ctrl-shift-i"
                and k.get("value") == "layout.toggle:" + ID and glob.get("ctrl-shift-i") == k.get("value")):
            del glob["ctrl-shift-i"]
    if json.dumps(keys, sort_keys=True) != before:
        out = os.path.join(stage, "new", KEYS)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        write_private(out, (json.dumps(keys, indent=2) + "\n").encode("utf-8"), 0o600)
        publish.append({"op": "writeFile", "rel": KEYS, "newFile": out})

publish.append({"op": "removeDir", "rel": "mods/" + ID})
publish.append({"op": "removeDir", "rel": "data/" + ID})
with open(os.path.join(stage, "plan.json"), "w", encoding="utf-8") as f:
    json.dump({"publish": publish}, f)
PY

  # Hold the stage until the transaction CONFIRMS (exit 0 or 1): a signal that
  # kills the transaction mid-flight must not let the EXIT trap reap the only
  # backup of the old mod / config files.
  IV_KEEP_STAGE=1
  tx_rc=0
  run_transaction || tx_rc=$?
  tx_status "$tx_rc" "uninstall transaction failed (rolled back or see message above)"
  # run_transaction set CONFIG_WRITTEN from the journal: a config file really
  # reached the live tree, which is the signal that justifies a layout reload.
  # A staged-but-byte-identical (unpublished) config does NOT trigger one.
  rm -rf -- "$stage"
  if [ "$CONFIG_WRITTEN" = "1" ]; then reload_running_layout; fi
  echo "Uninstall complete."
}

# ----------------------------------------------------------------- install --
do_install() {
  [ -d "$MOD_SRC" ] || fail "source mod not found: $MOD_SRC"
  if [ -n "$HERDR_APP_BIN" ]; then
    echo "Preflight: $HERDR_APP_BIN check $MOD_SRC"
    "$HERDR_APP_BIN" check "$MOD_SRC" || fail "herdr-app check failed; refusing to install"
  else
    echo "install.sh: herdr-app not found; skipping the preflight check (install it to validate mods)." >&2
  fi

  stage="$HERDR_HOME/mods/.loupe-stage-$$-$RANDOM"
  remember_stage "$stage"
  mkdir -p "$stage/mod/icons" "$HERDR_HOME/mods" || fail "failed to create staging dirs"

  local f
  for f in "$MOD_SRC"/*.js "$MOD_SRC"/mod.json "$MOD_SRC"/VERSION; do
    [ -f "$f" ] || continue
    cp -f "$f" "$stage/mod/$(basename "$f")" || fail "staging copy failed: $f"
  done
  cp -f "$MOD_SRC"/icons/*.svg "$stage/mod/icons/" || fail "staging icons failed"
  if [ -n "$HERDR_APP_BIN" ]; then
    "$HERDR_APP_BIN" check "$stage/mod" || fail "staged mod failed herdr-app check"
  fi

  python3 - "$HERDR_HOME" "$stage" <<'PY' || fail "config validation/patch staging failed"
import datetime, json, os, stat, sys

home, stage = sys.argv[1], sys.argv[2]
ID = "loupe"
LAYOUT = "layouts/Magpie.json"
KEYS = "keys.json"
MANIFEST = "data/loupe/install-manifest.json"
ALLOWED_CONTAINERS = ("sheet", "work-body")

def abs_path(rel):
    return os.path.join(home, rel)

def write_private(path, data, mode=0o600):
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        os.write(fd, data)
        os.fchmod(fd, mode)
    finally:
        os.close(fd)

def read_json(rel, fallback):
    p = abs_path(rel)
    try:
        st = os.lstat(p)
    except FileNotFoundError:
        return fallback
    if not stat.S_ISREG(st.st_mode):
        raise RuntimeError("refusing to read non-regular config: " + rel)
    with open(p, "r", encoding="utf-8") as f:
        raw = f.read()
    try:
        return json.loads(raw)
    except Exception as e:
        raise RuntimeError("invalid JSON: " + rel + ": " + str(e))

def deep_equal(a, b):
    if a is b:
        return True
    if type(a) is not type(b):
        return False
    if isinstance(a, list):
        return len(a) == len(b) and all(deep_equal(x, y) for x, y in zip(a, b))
    if isinstance(a, dict):
        if set(a.keys()) != set(b.keys()):
            return False
        return all(deep_equal(a[k], b[k]) for k in a)
    return a == b

def find_container(obj, cid):
    found = [None]
    def walk(n):
        if not isinstance(n, dict):
            return
        if n.get("id") == cid and isinstance(n.get("children"), list):
            found[0] = n
        if isinstance(n.get("children"), list):
            for c in n["children"]:
                walk(c)
        else:
            for v in n.values():
                if isinstance(v, dict):
                    walk(v)
    walk(obj)
    return found[0]

# ---- persistent Loupe trigger (sidebar-footer embedding) ----
FOOTER_ID = "sidebar-footer"
ROW_ID = "loupe-footer-row"
TRIGGER_ID = "loupe-trigger"

def get_layout_root(obj):
    if isinstance(obj, dict):
        if isinstance(obj.get("children"), list):
            return obj
        if isinstance(obj.get("root"), dict) and isinstance(obj["root"].get("children"), list):
            return obj["root"]
    return None

def find_child_by_id(obj, node_id):
    """First node with the given id inside the REAL layout tree: start ONLY
    from a supported layout root - the top-level object itself when it carries
    a `children` array, else its `root` wrapper - and recurse ONLY along
    layout nodes' `children` arrays. Arbitrary fields (content, props,
    options, ...) and unrelated lists are NEVER traversed, so mod custom data
    such as a `content.props.children` list can never be mistaken for a real
    layout node. Returns (children_list, index, node) or None."""
    root = get_layout_root(obj)
    if root is None:
        return None
    found = [None]
    def walk(n):
        if found[0] is not None or not isinstance(n, dict):
            return
        kids = n.get("children")
        if not isinstance(kids, list):
            return
        for i, c in enumerate(kids):
            if isinstance(c, dict) and c.get("id") == node_id:
                found[0] = (kids, i, c)
                return
            walk(c)
    walk(root)
    return found[0]

def is_loupe_row(node):
    """The trigger row we wrap the footer into: a `row` with children."""
    return isinstance(node, dict) and node.get("type") == "row" and isinstance(node.get("children"), list)

def owned_footer(footer):
    """True only when the manifest explicitly records our structured footer
    ownership (rowId + triggerId)."""
    return (isinstance(footer, dict)
            and footer.get("rowId") == ROW_ID
            and isinstance(footer.get("triggerId"), str) and bool(footer.get("triggerId")))

def make_trigger_block():
    return {"id": TRIGGER_ID, "type": "block", "size": {"px": 34},
            "content": {"mod": ID, "props": {"mode": "trigger"}}}

def footer_child(original):
    f = json.loads(json.dumps(original))
    f["size"] = {"weight": 1}
    return f

def make_footer_row(original):
    return {"id": ROW_ID, "type": "row", "size": {"px": 32},
            "children": [footer_child(original), make_trigger_block()]}

def find_first_container(obj):
    sheet = find_container(obj, "sheet")
    if sheet:
        return sheet, "sheet", True
    wb = find_container(obj, "work-body")
    if wb:
        return wb, "work-body", False
    return None, None, False

def collect_id_candidates(obj):
    out = []
    for cid in ALLOWED_CONTAINERS:
        c = find_container(obj, cid)
        if not c or not isinstance(c.get("children"), list):
            continue
        for i, n in enumerate(c["children"]):
            if isinstance(n, dict) and n.get("id") == ID:
                out.append({"containerId": cid, "index": i, "node": n})
    return out

def make_block(bare):
    b = {"id": ID, "type": "block", "hidden": False, "size": {"px": 340}, "min": 240, "max": 760, "content": {"mod": ID}}
    if bare:
        b["content"]["props"] = {"bare": True}
    return b

def is_canonical_node(node, container_id):
    return isinstance(node, dict) and deep_equal(node, make_block(container_id == "sheet"))

def migrate(raw):
    m = raw if isinstance(raw, dict) else {}
    if int(m.get("version", 0) or 0) >= 3:
        return m
    out = {
        "version": 3, "mod": ID,
        "linkHandler": ID if (m.get("addedLinkHandler") is True or m.get("linkHandler") == ID) else None,
        "blocks": list(m.get("blocks") or []),
        "keys": list(m.get("keys") or []),
        "installedAt": m.get("installedAt"), "updatedAt": m.get("updatedAt"),
    }
    if m.get("addedBlockId") == ID and not out["blocks"]:
        live = read_json(LAYOUT, None)
        if live:
            cands = collect_id_candidates(live)
            if len(cands) == 1 and is_canonical_node(cands[0]["node"], cands[0]["containerId"]):
                out["blocks"].append(cands[0])
    if m.get("addedKey") == "ctrl-shift-i" and not out["keys"]:
        out["keys"].append({"key": "ctrl-shift-i", "value": "layout.toggle:" + ID})
    return out

old = migrate(read_json(MANIFEST, {}))
manifest = {
    "version": 3, "mod": ID,
    "linkHandler": ID if old.get("linkHandler") == ID else None,
    "blocks": list(old.get("blocks") or []),
    "keys": list(old.get("keys") or []),
    # Carry over ONLY a proven structured ownership record; anything else
    # (legacy junk, absent) starts as null and is re-derived below.
    "footer": old.get("footer") if owned_footer(old.get("footer")) else None,
    "installedAt": old.get("installedAt") or datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "updatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}

publish = []
missing = []
layout = read_json(LAYOUT, None)
if layout is None:
    missing.append(LAYOUT)
if layout:
    before = json.dumps(layout, sort_keys=True)
    if not isinstance(layout.get("link_handlers"), list):
        layout["link_handlers"] = []
    if ID not in layout["link_handlers"]:
        layout["link_handlers"].append(ID)
        manifest["linkHandler"] = ID
    cands = collect_id_candidates(layout)
    legal_blocks = [b for b in (manifest.get("blocks") or [])
                    if isinstance(b, dict) and b.get("containerId") in ALLOWED_CONTAINERS and isinstance(b.get("index"), int)]
    managed = []
    if len(cands) == 1 and len(legal_blocks) == 1:
        b, c = legal_blocks[0], cands[0]
        if (c["containerId"] == b["containerId"] and c["index"] == b["index"]
                and is_canonical_node(c["node"], c["containerId"]) and deep_equal(c["node"], b.get("node"))):
            managed = [b]
    manifest["blocks"] = managed
    # ---- persistent Loupe trigger: wrap sidebar-footer into a 32px row ----
    # Done BEFORE the panel-block insert so the recorded block index stays
    # valid. Only nodes in a layout `children` array can be wrapped or maintained,
    # and both shapes must match (footer = block, row = row with children). The
    # manifest records STRUCTURED ownership (rowId/triggerId/wrappedId/
    # origSize): an idempotent reinstall only re-adds a MISSING trigger or
    # refreshes an OUTDATED own trigger IN PLACE (e.g. the 78px v0.1.2/v0.1.3
    # block becomes the current 34px spec) and never rewrites the row's other
    # children, so user edits to the footer or same-row controls survive every
    # reinstall.
    footer_ref = find_child_by_id(layout, FOOTER_ID)
    row_ref = find_child_by_id(layout, ROW_ID)
    layout_root = get_layout_root(layout)
    root_is_row_id = layout_root is not None and layout_root.get("id") == ROW_ID
    raw_footer = old.get("footer") if isinstance(old.get("footer"), dict) else {}
    owned = owned_footer(raw_footer)
    legacy_node = raw_footer.get("node") if isinstance(raw_footer.get("node"), dict) else None
    if row_ref is not None and is_loupe_row(row_ref[2]):
        # A `loupe-footer-row` is OURS to maintain only when the manifest
        # proves it: a valid structured footer record, or a legacy footer.node
        # migration. Without that proof the row is a user/manual row: never
        # claim it, never modify it, never register it, and never append an
        # orphan trigger into it.
        if owned or legacy_node is not None:
            kids = row_ref[2]["children"]
            idx = next((i for i, k in enumerate(kids)
                        if isinstance(k, dict) and k.get("id") == TRIGGER_ID), None)
            if idx is None:
                kids.append(make_trigger_block())
            else:
                # Upgrade path: a trigger written by an older release keeps its
                # id but may carry an outdated spec; replace OUR OWN node in
                # place with the current one. A same-id node that is NOT ours
                # (foreign content.mod) is never touched.
                k = kids[idx]
                if isinstance(k.get("content"), dict) and k["content"].get("mod") == ID:
                    kids[idx] = make_trigger_block()
            if not owned:
                # Legacy migration: record the proven old ownership as the
                # structured record. The saved node supplies the true pre-wrap
                # size when present.
                wrapped = next((k for k in kids
                                if isinstance(k, dict) and k.get("id") == FOOTER_ID and k.get("type") == "block"), None)
                size_src = legacy_node if legacy_node is not None else wrapped
                if size_src is not None:
                    manifest["footer"] = {
                        "rowId": ROW_ID, "triggerId": TRIGGER_ID, "wrappedId": FOOTER_ID,
                        "origSize": json.loads(json.dumps(size_src["size"])) if "size" in size_src else None,
                    }
    elif (row_ref is None and not root_is_row_id
          and footer_ref is not None and footer_ref[2].get("type") == "block"):
        # First wrap only when the id is free both at the real root and
        # among its descendants.
        node = footer_ref[2]
        manifest["footer"] = {
            "rowId": ROW_ID, "triggerId": TRIGGER_ID, "wrappedId": FOOTER_ID,
            "origSize": json.loads(json.dumps(node["size"])) if "size" in node else None,
        }
        footer_ref[0][footer_ref[1]] = make_footer_row(node)
    container, container_id, bare = find_first_container(layout)
    if container and not managed and not cands:
        block = make_block(bare)
        children = container["children"]
        panel_idx = next((i for i, c in enumerate(children) if isinstance(c, dict) and c.get("id") == "panel"), -1)
        index = panel_idx + 1 if panel_idx >= 0 else len(children)
        children.insert(index, block)
        manifest["blocks"] = [{"containerId": container_id, "index": index, "node": json.loads(json.dumps(block))}]
    if json.dumps(layout, sort_keys=True) != before:
        out = os.path.join(stage, "new", LAYOUT)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        write_private(out, (json.dumps(layout, indent=2) + "\n").encode("utf-8"), 0o600)
        publish.append({"op": "writeFile", "rel": LAYOUT, "newFile": out})

keys = read_json(KEYS, None)
if keys is None:
    missing.append(KEYS)
if keys:
    before = json.dumps(keys, sort_keys=True)
    if not isinstance(keys.get("global"), dict):
        keys["global"] = {}
    glob = keys["global"]
    WANT, VALUE = "ctrl-shift-i", "layout.toggle:" + ID
    owned = [k for k in manifest["keys"] if isinstance(k, dict) and k.get("key") == WANT
             and k.get("value") == VALUE and glob.get(WANT) == VALUE]
    manifest["keys"] = owned
    if WANT not in glob:
        taken = any(ID in str(v) for v in glob.values())
        if not taken:
            glob[WANT] = VALUE
            if not any(k.get("key") == WANT for k in manifest["keys"]):
                manifest["keys"].append({"key": WANT, "value": VALUE})
    if json.dumps(keys, sort_keys=True) != before:
        out = os.path.join(stage, "new", KEYS)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        write_private(out, (json.dumps(keys, indent=2) + "\n").encode("utf-8"), 0o600)
        publish.append({"op": "writeFile", "rel": KEYS, "newFile": out})

m_out = os.path.join(stage, "new", MANIFEST)
os.makedirs(os.path.dirname(m_out), exist_ok=True)
write_private(m_out, (json.dumps(manifest, indent=2) + "\n").encode("utf-8"), 0o600)
for f in (os.path.join(stage, "new", LAYOUT), os.path.join(stage, "new", KEYS), m_out):
    if os.path.exists(f):
        with open(f, "r", encoding="utf-8") as fh:
            json.load(fh)

publish.insert(0, {"op": "swapDir", "rel": "mods/" + ID, "newDir": os.path.join(stage, "mod")})
publish.append({"op": "mkdir", "rel": "data/loupe"})
publish.append({"op": "writeFile", "rel": MANIFEST, "newFile": m_out})
with open(os.path.join(stage, "plan.json"), "w", encoding="utf-8") as f:
    json.dump({"publish": publish}, f)
# herdr-app writes its default layout/keys on first launch; report the gap so the
# installer can say "run it once, then run me again" instead of silently skipping.
with open(os.path.join(stage, "missing"), "w", encoding="utf-8") as f:
    f.write("".join(m + "\n" for m in missing))
PY

  # Same hold as uninstall: only a confirmed transaction (exit 0 or 1) releases
  # the stage to the EXIT trap; a signal or an unconfirmed exit keeps it.
  IV_KEEP_STAGE=1
  tx_rc=0
  run_transaction || tx_rc=$?
  tx_status "$tx_rc" "install transaction failed (rolled back or see message above)"
  # Same signal as uninstall: run_transaction set CONFIG_WRITTEN from the
  # journal - only a config that was ACTUALLY published counts.
  if [ -s "$stage/missing" ]; then
    echo "warning: herdr-app has not written these files yet:"
    while IFS= read -r rel; do echo "  - $rel"; done < "$stage/missing"
    echo "  Start herdr-app once so it writes them, then run this installer again to"
    echo "  add the Loupe panel and shortcut. The mod files are already in place."
    rm -rf -- "$stage"
    echo "Mod files installed: $HERDR_HOME/mods/$MOD_NAME (panel and shortcut pending)"
  else
    rm -rf -- "$stage"
    echo "Install complete: $HERDR_HOME/mods/$MOD_NAME"
  fi
  if [ "$CONFIG_WRITTEN" = "1" ]; then
    reload_running_layout
    echo "If the Loupe panel or Ctrl+Shift+I does not show up yet, switch layouts or restart Herdr."
  fi
  echo "Run 'herdr-app check $HERDR_HOME/mods/$MOD_NAME' to verify the installed copy."
}

if [ "$ACTION" = "uninstall" ]; then do_uninstall; else do_install; fi