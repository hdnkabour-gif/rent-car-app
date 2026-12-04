#!/usr/bin/env bash
set -euo pipefail
ROOT=$(cd .. && pwd)
export LD_LIBRARY_PATH="$ROOT/runtime/root/usr/lib/x86_64-linux-gnu"
PGBIN="$ROOT/runtime/root/usr/lib/postgresql/18/bin"
RUN="$ROOT/runtime/uat-$(date -u +%Y%m%dT%H%M%S)"
mkdir -p "$RUN"
"$PGBIN/initdb" -D "$RUN/pgdata" --no-locale -E UTF8 -A trust > "$RUN/init.log"
"$PGBIN/pg_ctl" -D "$RUN/pgdata" -l "$RUN/postgres.log" -o "-c listen_addresses=127.0.0.1 -c unix_socket_directories='' -p 55432" start
trap '"$PGBIN/pg_ctl" -D "$RUN/pgdata" -m fast stop' EXIT
"$PGBIN/createdb" -h 127.0.0.1 -p 55432 -U agent uat_fleetora_commercial
export UAT_DATABASE_URL=postgresql://agent@127.0.0.1:55432/uat_fleetora_commercial
export UAT_STORAGE_DIR="$RUN/files"
export UAT_EVIDENCE_FILE="commercial-uat/evidence/$(basename "$RUN").jsonl"
node commercial-uat/run.mjs
