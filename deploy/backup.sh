#!/usr/bin/env bash
# Back up fal-studio's data directory (library SQLite, copied media, clipping
# jobs) to a dated tarball and keep the newest N. Runs ON THE VPS as root,
# e.g. from cron (DEPLOY.md, "Backups"):
#
#   /opt/fal-studio/deploy/backup.sh               full backup, keep 7
#   /opt/fal-studio/deploy/backup.sh --db-only     only the SQLite databases (small)
#   /opt/fal-studio/deploy/backup.sh --keep 14 --dest /opt/fal-studio-backups
#   /opt/fal-studio/deploy/backup.sh --dry-run     show what would happen
#
# SQLite files are not copied raw while the app may be writing them: each one
# is snapshotted through the running container with `VACUUM INTO` (Node's
# built-in node:sqlite), which gives a consistent copy without stopping the
# app. If the container is not running, the files are copied as they are.
#
# Output: <dest>/fal-studio-data-YYYYmmdd-HHMMSS[-db].tar.gz (mode 600).
# Restore: see DEPLOY.md, "Restore from a backup".

set -euo pipefail

DATA_DIR="${FAL_STUDIO_DATA:-/opt/fal-studio/data}"
DEST="/opt/fal-studio-backups"
KEEP=7
DB_ONLY=0
DRY_RUN=0
CONTAINER="${FAL_STUDIO_CONTAINER:-fal-studio}"
SNAP_DIR_NAME=".backup-snapshots"

while [ $# -gt 0 ]; do
    case "$1" in
        --dest) DEST="$2"; shift 2 ;;
        --keep) KEEP="$2"; shift 2 ;;
        --db-only) DB_ONLY=1; shift ;;
        --dry-run|-n) DRY_RUN=1; shift ;;
        -h|--help) sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "Unknown option: $1 (try --help)" >&2; exit 2 ;;
    esac
done

die() { echo "backup: $*" >&2; exit 1; }
log() { echo "backup: $*"; }

[[ "$KEEP" =~ ^[0-9]+$ ]] && [ "$KEEP" -ge 1 ] || die "--keep must be a positive number"
[ -d "$DATA_DIR" ] || die "$DATA_DIR does not exist (nothing to back up yet?)"

STAMP="$(date +%Y%m%d-%H%M%S)"
KIND=$([ "$DB_ONLY" = 1 ] && echo "-db" || echo "")
ARCHIVE="$DEST/fal-studio-data-${STAMP}${KIND}.tar.gz"

# SQLite databases: files with a database extension and the SQLite header.
mapfile -t DBS < <(cd "$DATA_DIR" && find . -path "./$SNAP_DIR_NAME" -prune -o -type f \
    \( -name '*.db' -o -name '*.sqlite' -o -name '*.sqlite3' -o -name '*.db3' \) -print 2>/dev/null \
    | while read -r f; do [ "$(head -c 15 "$f" 2>/dev/null)" = "SQLite format 3" ] && echo "${f#./}"; done | sort)

DATA_KB=$(du -sk "$DATA_DIR" | cut -f1)
CONTAINER_UP=0
if docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -q true; then CONTAINER_UP=1; fi

log "data: $DATA_DIR ($((DATA_KB / 1024)) MB), databases: ${#DBS[@]}, container running: $([ $CONTAINER_UP = 1 ] && echo yes || echo no)"
for db in "${DBS[@]}"; do log "  db: $db"; done
log "archive: $ARCHIVE (keep newest $KEEP$([ "$DB_ONLY" = 1 ] && echo ' db-only') backups)"

if [ "$DRY_RUN" = 1 ]; then
    mapfile -t OLD < <(ls -1t "$DEST"/fal-studio-data-*"${KIND}".tar.gz 2>/dev/null | grep -E "/fal-studio-data-[0-9]{8}-[0-9]{6}${KIND}\.tar\.gz$" | tail -n +"$KEEP" || true)
    for f in "${OLD[@]}"; do log "  would rotate out: $f"; done
    log "dry run: nothing written"
    exit 0
fi

mkdir -p "$DEST"
chmod 700 "$DEST"

# One backup at a time.
exec 9>"$DEST/.backup.lock"
flock -n 9 || die "another backup is running"

# Free space: need the data size (worst case, incompressible media) + 10%.
FREE_KB=$(df -Pk "$DEST" | awk 'NR==2 {print $4}')
NEED_KB=$(( DB_ONLY == 1 ? 102400 : DATA_KB + DATA_KB / 10 + 102400 ))
[ "$FREE_KB" -gt "$NEED_KB" ] || die "not enough space in $DEST: $((FREE_KB / 1024)) MB free, need ~$((NEED_KB / 1024)) MB"

STAGING="$(mktemp -d "$DEST/.staging-XXXXXX")"
SNAPS="$DATA_DIR/$SNAP_DIR_NAME"
cleanup() {
    rm -rf "$STAGING" "$DEST/.partial-$STAMP.tar.gz"
    rm -rf "$SNAPS"
}
trap cleanup EXIT

# 1. Staging tree. Hard links when $DEST is on the same filesystem as the data
#    (instant, no extra space), otherwise a real copy.
if [ "$DB_ONLY" = 0 ]; then
    if ! { [ "$(stat -c %d "$DATA_DIR")" = "$(stat -c %d "$DEST")" ] && cp -al "$DATA_DIR/." "$STAGING/" 2>/dev/null; }; then
        find "$STAGING" -mindepth 1 -delete
        cp -a "$DATA_DIR/." "$STAGING/"
    fi
    rm -rf "$STAGING/$SNAP_DIR_NAME"
fi

# 2. Consistent SQLite snapshots replace the live files (and their -wal/-shm).
for db in "${DBS[@]}"; do
    mkdir -p "$STAGING/$(dirname "$db")"
    rm -f "$STAGING/$db" "$STAGING/$db-wal" "$STAGING/$db-shm" "$STAGING/$db-journal"
    if [ "$CONTAINER_UP" = 1 ]; then
        docker exec -u node "$CONTAINER" mkdir -p "/data/$SNAP_DIR_NAME/$(dirname "$db")"
        docker exec -u node "$CONTAINER" node --no-warnings -e '
            const { DatabaseSync } = require("node:sqlite");
            const [src, dst] = process.argv.slice(1);
            const db = new DatabaseSync(src, { readOnly: true });
            db.exec(`VACUUM INTO '\''${dst.replace(/'\''/g, "'\'''\''")}'\''`);
            db.close();
        ' "/data/$db" "/data/$SNAP_DIR_NAME/$db"
        mv "$SNAPS/$db" "$STAGING/$db"
    else
        cp -a "$DATA_DIR/$db" "$STAGING/$db"
        for ext in -wal -shm; do [ -f "$DATA_DIR/$db$ext" ] && cp -a "$DATA_DIR/$db$ext" "$STAGING/$db$ext"; done
    fi
    log "snapshot: $db ($(du -h "$STAGING/$db" | cut -f1))"
done

# 3. Tarball (gzip -1: media is already compressed, so favour speed), written
#    to a partial name and renamed only when complete.
tar -C "$STAGING" -cf - . | gzip -1 > "$DEST/.partial-$STAMP.tar.gz"
chmod 600 "$DEST/.partial-$STAMP.tar.gz"
mv "$DEST/.partial-$STAMP.tar.gz" "$ARCHIVE"
log "wrote $ARCHIVE ($(du -h "$ARCHIVE" | cut -f1))"

# 4. Rotation: keep the newest $KEEP archives of this kind (full or db-only).
ls -1t "$DEST"/fal-studio-data-*"${KIND}".tar.gz 2>/dev/null \
    | grep -E "/fal-studio-data-[0-9]{8}-[0-9]{6}${KIND}\.tar\.gz$" \
    | tail -n +"$((KEEP + 1))" \
    | while read -r old; do rm -f "$old"; log "rotated out: $old"; done
