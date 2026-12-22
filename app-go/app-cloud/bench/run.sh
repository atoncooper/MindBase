#!/usr/bin/env bash
# app-cloud bench runner (load | stress | concurrency) using JMeter 5.6.3 + analyze.py.
# Defaults come from bench.properties; CLI flags override. Run --help for options.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROPS_FILE="$HERE/bench.properties"
[[ -f "$PROPS_FILE" ]] || { echo "bench.properties not found: $PROPS_FILE" >&2; exit 2; }

# ── load bench.properties (simple key=value; # comments) ─────────────
declare -A PROPS=()
while IFS='=' read -r key value || [[ -n "$key" ]]; do
  key="${key%$'\r'}"
  value="${value%$'\r'}"
  [[ -z "$key" || "$key" == \#* ]] && continue
  PROPS["$key"]="$value"
done < "$PROPS_FILE"

prop() {
  local k="$1" d="${2:-}"
  if [[ -n "${PROPS[$k]:-}" ]]; then printf '%s' "${PROPS[$k]}"; else printf '%s' "$d"; fi
}

to_win() {
  if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s' "$1"; fi
}

resolve_file() {
  local p="$1" what="$2"
  if command -v cygpath >/dev/null 2>&1; then p="$(cygpath -u "$p")"; fi
  if [[ "$p" != /* ]]; then
    if [[ -e "$PWD/$p" ]]; then p="$PWD/$p"; elif [[ -e "$HERE/$p" ]]; then p="$HERE/$p"; fi
  fi
  if [[ ! -f "$p" ]]; then echo "$what not found: $p" >&2; exit 2; fi
  (cd "$(dirname "$p")" && printf '%s/%s\n' "$(pwd)" "$(basename "$p")")
}

usage() {
  cat <<'EOF'
Usage: ./run.sh [scenario] [options]
Scenarios: load (default) | stress | concurrency | media | journey

Common options:
  --scenario, -s NAME        load | stress | concurrency | media | journey (default load)
  --host NAME                target host (default bench.properties: 127.0.0.1)
  --port N                   target port (default 8007)
  --protocol http|https      default http
  --threads, -t N            load/stress: thread count; concurrency: quota-stampede threads
  --ramp, -r SECONDS         load/stress ramp-up seconds
  --duration, -d SECONDS     load/stress total duration seconds
  --uids-file PATH           X-Uid CSV for load/stress (default seed/uids.csv)
  --truststore PATH          PKCS12/JKS truststore for self-signed HTTPS (or BENCH_TRUSTSTORE)
  --truststore-password PW   default changeit (or BENCH_TRUSTSTORE_PASSWORD)
  --truststore-type TYPE     optional, e.g. JKS (or BENCH_TRUSTSTORE_TYPE)
  --result-dir DIR           fresh/empty output dir (default results/<scenario>-<timestamp>)
  --no-analyze               run JMeter only; skip analyze.py SLO enforcement
  --error-rate-max F         max error fraction overall and per label (default 0.01)
  --p95-max-ms N             overall p95 gate in ms (default 2000)
  --label-p95-max-ms N       per-label p95 gate in ms (default labelP95MaxMs)
  --p99-max-ms N             overall p99 gate in ms, 0 disables (default 5000)
  --bucket-seconds N         analyzer timeline bucket width (default 15; 0 disables)
  --jmeter PATH              jmeter executable (or BENCH_JMETER)
  --python PATH              Python 3 executable for analyze.py (or BENCH_PYTHON)
  -h, --help                 this help

Concurrency options:
  --quota-uid N              uid for the quota stampede (default 10001)
  --upload-uid N             uid for the upload-init cap race (default 10002); use a
                             uid with no in-flight upload reservations from the last hour
  --quota-threads N          quota-stampede threads (default 30)
  --quota-rounds N           synchronized quota rounds (default 3)
  --upload-threads N         racing upload-init threads (default 12)
  --upload-rounds N          synchronized upload rounds (default 1)
  --upload-cap N             expected per-uid upload concurrency cap for the analyzer (default 5)
  --upload-file-size BYTES   declared file size per init (default 1048576)

Media / journey options:
  --media-uid N              media scenario uid (default 10102; dedicated empty seed user)
  --journey-uid N            journey scenario uid (default 10101; dedicated empty seed user)
  --hls-base-url URL         anonymous MinIO base for /hls/* (default hlsBaseUrl in bench.properties,
                             e.g. http://127.0.0.1:19000/drive-videos); playlist = base + playlistUrl
  --hls-max-polls N          max GET /hls polls before failing (default 120 x 500 ms = 60 s)

Examples:
  ./run.sh load
  ./run.sh media --port 18007
  ./run.sh journey --port 18007
  ./run.sh media --port 18007 --hls-base-url http://127.0.0.1:19000/drive-videos --media-uid 10102  ./run.sh load --port 18007
  ./run.sh stress --port 18007 --threads 200 --ramp 180 --duration 300
  ./run.sh concurrency --port 18007 --upload-uid 10002
  ./run.sh load --protocol https --truststore /path/dev-truststore.p12 --truststore-password changeit
EOF
}

SCENARIO=""; HOST_NAME=""; PORT=""; PROTOCOL=""
THREADS=""; RAMP=""; DURATION=""; UIDS_FILE=""
TRUSTSTORE=""; TRUSTSTORE_PASSWORD=""; TRUSTSTORE_TYPE=""
RESULT_DIR=""; QUOTA_UID=""; UPLOAD_UID=""; QUOTA_THREADS=""; QUOTA_ROUNDS=""
UPLOAD_THREADS=""; UPLOAD_ROUNDS=""; UPLOAD_CAP=""; UPLOAD_FILE_SIZE=""
MEDIA_UID=""; JOURNEY_UID=""; HLS_BASE_URL=""; HLS_MAX_POLLS=""
ERROR_RATE_MAX=""; P95_MAX_MS=""; LABEL_P95_MAX_MS=""; P99_MAX_MS=""; BUCKET_SECONDS=""
NO_ANALYZE=0; JMETER=""; PYTHON_BIN=""

while [[ $# -gt 0 ]]; do
  arg="$1"
  if [[ "$arg" == --*=* ]]; then
    set -- "${arg%%=*}" "${arg#*=}" "${@:2}"
  fi
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --no-analyze) NO_ANALYZE=1; shift ;;
    --scenario|-s) SCENARIO="${2:?missing value for $1}"; shift 2 ;;
    --host) HOST_NAME="${2:?missing value for $1}"; shift 2 ;;
    --port) PORT="${2:?missing value for $1}"; shift 2 ;;
    --protocol) PROTOCOL="${2:?missing value for $1}"; shift 2 ;;
    --threads|-t) THREADS="${2:?missing value for $1}"; shift 2 ;;
    --ramp|-r) RAMP="${2:?missing value for $1}"; shift 2 ;;
    --duration|-d) DURATION="${2:?missing value for $1}"; shift 2 ;;
    --uids-file) UIDS_FILE="${2:?missing value for $1}"; shift 2 ;;
    --truststore) TRUSTSTORE="${2:?missing value for $1}"; shift 2 ;;
    --truststore-password) TRUSTSTORE_PASSWORD="${2:?missing value for $1}"; shift 2 ;;
    --truststore-type) TRUSTSTORE_TYPE="${2:?missing value for $1}"; shift 2 ;;
    --result-dir) RESULT_DIR="${2:?missing value for $1}"; shift 2 ;;
    --quota-uid) QUOTA_UID="${2:?missing value for $1}"; shift 2 ;;
    --upload-uid) UPLOAD_UID="${2:?missing value for $1}"; shift 2 ;;
    --quota-threads) QUOTA_THREADS="${2:?missing value for $1}"; shift 2 ;;
    --quota-rounds) QUOTA_ROUNDS="${2:?missing value for $1}"; shift 2 ;;
    --upload-threads) UPLOAD_THREADS="${2:?missing value for $1}"; shift 2 ;;
    --upload-rounds) UPLOAD_ROUNDS="${2:?missing value for $1}"; shift 2 ;;
    --upload-cap) UPLOAD_CAP="${2:?missing value for $1}"; shift 2 ;;
    --upload-file-size) UPLOAD_FILE_SIZE="${2:?missing value for $1}"; shift 2 ;;
    --media-uid) MEDIA_UID="${2:?missing value for $1}"; shift 2 ;;
    --journey-uid) JOURNEY_UID="${2:?missing value for $1}"; shift 2 ;;
    --hls-base-url) HLS_BASE_URL="${2:?missing value for $1}"; shift 2 ;;
    --hls-max-polls) HLS_MAX_POLLS="${2:?missing value for $1}"; shift 2 ;;    --error-rate-max) ERROR_RATE_MAX="${2:?missing value for $1}"; shift 2 ;;
    --p95-max-ms) P95_MAX_MS="${2:?missing value for $1}"; shift 2 ;;
    --label-p95-max-ms) LABEL_P95_MAX_MS="${2:?missing value for $1}"; shift 2 ;;
    --p99-max-ms) P99_MAX_MS="${2:?missing value for $1}"; shift 2 ;;
    --bucket-seconds) BUCKET_SECONDS="${2:?missing value for $1}"; shift 2 ;;
    --jmeter) JMETER="${2:?missing value for $1}"; shift 2 ;;
    --python) PYTHON_BIN="${2:?missing value for $1}"; shift 2 ;;
    load|stress|concurrency|media|journey)
      if [[ -z "$SCENARIO" ]]; then SCENARIO="$1"; shift; else echo "Unexpected positional argument: $1" >&2; exit 2; fi ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

SCENARIO="${SCENARIO:-load}"
case "$SCENARIO" in load|stress|concurrency|media|journey) ;; *) echo "Unknown scenario '$SCENARIO' (expected load, stress, concurrency, media, journey)" >&2; exit 2 ;; esac
PLAN="$HERE/$SCENARIO.jmx"
[[ -f "$PLAN" ]] || { echo "plan not found: $PLAN" >&2; exit 2; }

[[ -n "$HOST_NAME" ]] || HOST_NAME="$(prop host 127.0.0.1)"
[[ -n "$PORT" ]] || PORT="$(prop port 8007)"
[[ -n "$PROTOCOL" ]] || PROTOCOL="$(prop protocol http)"
case "$PROTOCOL" in http|https) ;; *) echo "protocol must be http or https (got '$PROTOCOL')" >&2; exit 2 ;; esac
[[ "$PORT" =~ ^[0-9]+$ ]] && (( PORT >= 1 && PORT <= 65535 )) || { echo "port must be 1-65535 (got '$PORT')" >&2; exit 2; }

[[ -n "$ERROR_RATE_MAX" ]] || ERROR_RATE_MAX="$(prop errorRateMax 0.01)"
[[ -n "$P95_MAX_MS" ]] || P95_MAX_MS="$(prop p95MaxMs 2000)"
[[ -n "$LABEL_P95_MAX_MS" ]] || LABEL_P95_MAX_MS="$(prop labelP95MaxMs "$P95_MAX_MS")"
[[ -n "$P99_MAX_MS" ]] || P99_MAX_MS="$(prop p99MaxMs 5000)"
[[ -n "$BUCKET_SECONDS" ]] || BUCKET_SECONDS="$(prop bucketSeconds 15)"

JMETER_PROPS=()
if [[ "$SCENARIO" == "load" || "$SCENARIO" == "stress" ]]; then
  if [[ "$SCENARIO" == "load" ]]; then def_threads=20; def_ramp=10; def_duration=60; else def_threads=200; def_ramp=180; def_duration=300; fi
  [[ -n "$THREADS" ]] || THREADS="$(prop "${SCENARIO}Threads" "$def_threads")"
  [[ -n "$RAMP" ]] || RAMP="$(prop "${SCENARIO}Ramp" "$def_ramp")"
  [[ -n "$DURATION" ]] || DURATION="$(prop "${SCENARIO}Duration" "$def_duration")"
  [[ "$THREADS" =~ ^[0-9]+$ ]] && (( THREADS >= 1 )) || { echo "threads must be >= 1" >&2; exit 2; }
  [[ "$RAMP" =~ ^[0-9]+$ ]] || { echo "ramp must be >= 0 seconds" >&2; exit 2; }
  [[ "$DURATION" =~ ^[0-9]+$ ]] && (( DURATION >= 1 )) || { echo "duration must be >= 1 second" >&2; exit 2; }
  if [[ "$SCENARIO" == "stress" ]] && (( DURATION <= RAMP )); then
    echo "WARNING: stress duration ($DURATION s) <= ramp ($RAMP s): no plateau at peak threads; pass --duration greater than --ramp." >&2
  fi
  if [[ -z "$UIDS_FILE" ]]; then
    UIDS_FILE="$HERE/$(prop uidsFile seed/uids.csv)"
  fi
  UIDS_FILE="$(resolve_file "$UIDS_FILE" "uids file")"
  JMETER_PROPS+=("-J${SCENARIO}Threads=$THREADS" "-J${SCENARIO}Ramp=$RAMP" "-J${SCENARIO}Duration=$DURATION" "-JuidsFile=$(to_win "$UIDS_FILE")")
  SHAPE_TEXT="threads=$THREADS ramp=${RAMP}s duration=${DURATION}s uidsFile=$UIDS_FILE"
elif [[ "$SCENARIO" == "concurrency" ]]; then
  if [[ -n "$RAMP" || -n "$DURATION" ]]; then
    echo "WARNING: --ramp/--duration do not apply to the concurrency scenario (synchronized fixed loops); ignored." >&2
  fi
  if [[ -z "$QUOTA_THREADS" ]]; then
    if [[ -n "$THREADS" ]]; then QUOTA_THREADS="$THREADS"; else QUOTA_THREADS="$(prop quotaThreads 30)"; fi
  fi
  [[ -n "$QUOTA_ROUNDS" ]] || QUOTA_ROUNDS="$(prop quotaRounds 3)"
  [[ -n "$UPLOAD_THREADS" ]] || UPLOAD_THREADS="$(prop uploadThreads 12)"
  [[ -n "$UPLOAD_ROUNDS" ]] || UPLOAD_ROUNDS="$(prop uploadRounds 1)"
  [[ -n "$QUOTA_UID" ]] || QUOTA_UID="$(prop quotaUid 10001)"
  [[ -n "$UPLOAD_UID" ]] || UPLOAD_UID="$(prop uploadUid 10002)"
  [[ -n "$UPLOAD_FILE_SIZE" ]] || UPLOAD_FILE_SIZE="$(prop uploadFileSize 1048576)"
  [[ -n "$UPLOAD_CAP" ]] || UPLOAD_CAP="$(prop uploadCap 5)"
  for pair in "quota_threads:$QUOTA_THREADS:2" "quota_rounds:$QUOTA_ROUNDS:1" "upload_threads:$UPLOAD_THREADS:1" "upload_rounds:$UPLOAD_ROUNDS:1" "upload_file_size:$UPLOAD_FILE_SIZE:1"; do
    name="${pair%%:*}"; rest="${pair#*:}"; val="${rest%%:*}"; min="${rest##*:}"
    [[ "$val" =~ ^[0-9]+$ ]] && (( val >= min )) || { echo "$name must be an integer >= $min (got '$val')" >&2; exit 2; }
  done
  [[ "$QUOTA_UID" =~ ^[1-9][0-9]*$ ]] || { echo "quota-uid must be a positive integer" >&2; exit 2; }
  [[ "$UPLOAD_UID" =~ ^[1-9][0-9]*$ ]] || { echo "upload-uid must be a positive integer" >&2; exit 2; }
  [[ "$UPLOAD_CAP" =~ ^[0-9]+$ ]] || { echo "upload-cap must be a non-negative integer" >&2; exit 2; }
  JMETER_PROPS+=("-JquotaThreads=$QUOTA_THREADS" "-JquotaRounds=$QUOTA_ROUNDS" "-JuploadThreads=$UPLOAD_THREADS" "-JuploadRounds=$UPLOAD_ROUNDS" "-JquotaUid=$QUOTA_UID" "-JuploadUid=$UPLOAD_UID" "-JuploadFileSize=$UPLOAD_FILE_SIZE")
  SHAPE_TEXT="quota: uid=$QUOTA_UID threads=$QUOTA_THREADS rounds=$QUOTA_ROUNDS | upload: uid=$UPLOAD_UID threads=$UPLOAD_THREADS rounds=$UPLOAD_ROUNDS fileSize=$UPLOAD_FILE_SIZE cap=$UPLOAD_CAP"
else
  # media | journey: sequential lifecycle scenarios (fixed 1 thread x 1 loop)
  if [[ -n "$THREADS" || -n "$RAMP" || -n "$DURATION" ]]; then
    echo "WARNING: --threads/--ramp/--duration do not apply to the $SCENARIO scenario (fixed 1 thread x 1 loop); ignored." >&2
  fi
  VIDEO_PROP="$(prop mediaVideoAsset assets/sample.mp4)"
  if [[ "$VIDEO_PROP" == /* || "$VIDEO_PROP" == [A-Za-z]:* ]]; then MEDIA_VIDEO_ASSET="$(resolve_file "$VIDEO_PROP" "media video asset")"; else MEDIA_VIDEO_ASSET="$(resolve_file "$HERE/$VIDEO_PROP" "media video asset")"; fi
  if [[ "$SCENARIO" == "media" ]]; then
    [[ -n "$MEDIA_UID" ]] || MEDIA_UID="$(prop mediaUid 10102)"
    [[ "$MEDIA_UID" =~ ^[1-9][0-9]*$ ]] || { echo "media-uid must be a positive integer" >&2; exit 2; }
    [[ -n "$HLS_BASE_URL" ]] || HLS_BASE_URL="$(prop hlsBaseUrl http://127.0.0.1:19000/drive-videos)"
    HLS_BASE_URL="${HLS_BASE_URL%/}"
    [[ -n "$HLS_MAX_POLLS" ]] || HLS_MAX_POLLS="$(prop hlsMaxPolls 120)"
    [[ "$HLS_MAX_POLLS" =~ ^[0-9]+$ ]] && (( HLS_MAX_POLLS >= 1 )) || { echo "hls-max-polls must be >= 1" >&2; exit 2; }
    DOC_PROP="$(prop mediaDocAsset assets/sample.txt)"
    if [[ "$DOC_PROP" == /* || "$DOC_PROP" == [A-Za-z]:* ]]; then MEDIA_DOC_ASSET="$(resolve_file "$DOC_PROP" "media doc asset")"; else MEDIA_DOC_ASSET="$(resolve_file "$HERE/$DOC_PROP" "media doc asset")"; fi
    JMETER_PROPS+=("-JmediaUid=$MEDIA_UID" "-JhlsBaseUrl=$HLS_BASE_URL" "-JhlsMaxPolls=$HLS_MAX_POLLS" "-JmediaVideoAsset=$(to_win "$MEDIA_VIDEO_ASSET")" "-JmediaDocAsset=$(to_win "$MEDIA_DOC_ASSET")")
    SHAPE_TEXT="media: uid=$MEDIA_UID hlsBaseUrl=$HLS_BASE_URL hlsMaxPolls=$HLS_MAX_POLLS videoAsset=$MEDIA_VIDEO_ASSET docAsset=$MEDIA_DOC_ASSET"
  else
    [[ -n "$JOURNEY_UID" ]] || JOURNEY_UID="$(prop journeyUid 10101)"
    [[ "$JOURNEY_UID" =~ ^[1-9][0-9]*$ ]] || { echo "journey-uid must be a positive integer" >&2; exit 2; }
    NOTE_PROP="$(prop journeyNoteAsset assets/journey-note.md)"
    if [[ "$NOTE_PROP" == /* || "$NOTE_PROP" == [A-Za-z]:* ]]; then JOURNEY_NOTE_ASSET="$(resolve_file "$NOTE_PROP" "journey note asset")"; else JOURNEY_NOTE_ASSET="$(resolve_file "$HERE/$NOTE_PROP" "journey note asset")"; fi
    JMETER_PROPS+=("-JjourneyUid=$JOURNEY_UID" "-JmediaVideoAsset=$(to_win "$MEDIA_VIDEO_ASSET")" "-JjourneyNoteAsset=$(to_win "$JOURNEY_NOTE_ASSET")")
    SHAPE_TEXT="journey: uid=$JOURNEY_UID videoAsset=$MEDIA_VIDEO_ASSET noteAsset=$JOURNEY_NOTE_ASSET"
  fi
fi

# ── optional truststore (self-signed dev TLS) ───────────────────────
[[ -n "$TRUSTSTORE" ]] || TRUSTSTORE="${BENCH_TRUSTSTORE:-}"
if [[ -z "$TRUSTSTORE_PASSWORD" ]]; then TRUSTSTORE_PASSWORD="${BENCH_TRUSTSTORE_PASSWORD:-changeit}"; fi
[[ -n "$TRUSTSTORE_TYPE" ]] || TRUSTSTORE_TYPE="${BENCH_TRUSTSTORE_TYPE:-}"
TRUST_ARGS=()
if [[ -n "$TRUSTSTORE" ]]; then
  TRUSTSTORE="$(resolve_file "$TRUSTSTORE" "truststore")"
  TRUST_ARGS+=("-Djavax.net.ssl.trustStore=$(to_win "$TRUSTSTORE")" "-Djavax.net.ssl.trustStorePassword=$TRUSTSTORE_PASSWORD")
  if [[ -n "$TRUSTSTORE_TYPE" ]]; then TRUST_ARGS+=("-Djavax.net.ssl.trustStoreType=$TRUSTSTORE_TYPE"); fi
fi

# ── result directory (fresh or empty) ───────────────────────────────
if [[ -z "$RESULT_DIR" ]]; then
  RESULT_DIR="$HERE/results/$SCENARIO-$(date +%Y%m%d-%H%M%S)"
else
  if command -v cygpath >/dev/null 2>&1; then RESULT_DIR="$(cygpath -u "$RESULT_DIR")"; fi
  if [[ "$RESULT_DIR" != /* ]]; then RESULT_DIR="$PWD/$RESULT_DIR"; fi
fi
if [[ -d "$RESULT_DIR" ]]; then
  if [[ -n "$(ls -A "$RESULT_DIR" 2>/dev/null || true)" ]]; then echo "Result directory exists and is not empty: $RESULT_DIR (pass a fresh --result-dir)" >&2; exit 2; fi
else
  mkdir -p "$RESULT_DIR"
fi
RESULT_DIR="$(cd "$RESULT_DIR" && pwd)"
JTL="$RESULT_DIR/results.jtl"
LOG="$RESULT_DIR/jmeter.log"
REPORT_DIR="$RESULT_DIR/html"
SUMMARY="$RESULT_DIR/summary.txt"

# ── executables ─────────────────────────────────────────────────────
[[ -n "$JMETER" ]] || JMETER="${BENCH_JMETER:-jmeter}"
if ! command -v "$JMETER" >/dev/null 2>&1 && [[ ! -x "$JMETER" ]]; then
  echo "JMeter executable not found: $JMETER (pass --jmeter <path> or set BENCH_JMETER)" >&2; exit 2
fi

echo "app-cloud bench: scenario=$SCENARIO target=$PROTOCOL://$HOST_NAME:$PORT"
echo "  $SHAPE_TEXT"
echo "  result dir: $RESULT_DIR"
if [[ "$PROTOCOL" == "https" && ${#TRUST_ARGS[@]} -eq 0 ]]; then
  echo "  note: HTTPS without --truststore/BENCH_TRUSTSTORE uses the JVM default truststore; self-signed dev certs need a truststore."
fi

# ── run JMeter ──────────────────────────────────────────────────────
JMETER_ARGS=(-n -t "$(to_win "$PLAN")" -q "$(to_win "$PROPS_FILE")" -l "$(to_win "$JTL")" -j "$(to_win "$LOG")" -e -o "$(to_win "$REPORT_DIR")" "-Jhost=$HOST_NAME" "-Jport=$PORT" "-Jprotocol=$PROTOCOL")
JMETER_ARGS+=("${JMETER_PROPS[@]}")
if [[ ${#TRUST_ARGS[@]} -gt 0 ]]; then JMETER_ARGS+=("${TRUST_ARGS[@]}"); fi

set +e
"$JMETER" "${JMETER_ARGS[@]}"
JMETER_CODE=$?
set -e
if [[ $JMETER_CODE -ne 0 && ! -f "$JTL" ]]; then
  echo "JMeter failed with exit code $JMETER_CODE; see $LOG" >&2
  exit "$JMETER_CODE"
fi
if [[ $JMETER_CODE -ne 0 ]]; then
  echo "WARNING: JMeter exited with code $JMETER_CODE; analyzing the JTL it produced (see $LOG)." >&2
fi
echo "JMeter JTL: $JTL"
echo "JMeter HTML report: $REPORT_DIR/index.html"

if [[ "$NO_ANALYZE" -eq 1 ]]; then
  echo "Analyzer skipped (--no-analyze)."
  exit 0
fi

# ── analyze + enforce thresholds ────────────────────────────────────
if [[ -z "$PYTHON_BIN" ]]; then
  if [[ -n "${BENCH_PYTHON:-}" ]]; then PYTHON_BIN="$BENCH_PYTHON"
  elif [[ -n "${PYTHON:-}" ]]; then PYTHON_BIN="$PYTHON"
  elif command -v python >/dev/null 2>&1 && python -c 'import sys' >/dev/null 2>&1; then PYTHON_BIN="python"
  elif command -v python3 >/dev/null 2>&1; then PYTHON_BIN="python3"
  else echo "Python 3 executable not found (pass --python or set BENCH_PYTHON)" >&2; exit 2
  fi
fi

ANALYZE_ARGS=(--jtl "$(to_win "$JTL")" --scenario "$SCENARIO" --error-rate-max "$ERROR_RATE_MAX" --p95-max-ms "$P95_MAX_MS" --label-p95-max-ms "$LABEL_P95_MAX_MS" --p99-max-ms "$P99_MAX_MS" --bucket-seconds "$BUCKET_SECONDS")
if [[ "$SCENARIO" == "concurrency" && "$UPLOAD_CAP" =~ ^[0-9]+$ ]] && (( UPLOAD_CAP > 0 )); then
  ANALYZE_ARGS+=(--upload-cap "$UPLOAD_CAP")
fi

set +e
"$PYTHON_BIN" "$(to_win "$HERE/analyze.py")" "${ANALYZE_ARGS[@]}" 2>&1 | tee "$SUMMARY"
ANALYZE_CODE="${PIPESTATUS[0]}"
set -e
echo "Analyzer summary: $SUMMARY"
if [[ "$ANALYZE_CODE" -eq 0 ]]; then
  echo "RESULT: PASS (bench scenario $SCENARIO)"
else
  echo "RESULT: FAIL / ERROR (analyzer exit $ANALYZE_CODE; bench scenario $SCENARIO)"
fi
exit "$ANALYZE_CODE"
