# app-cloud bench — load / stress / concurrency / media / journey

Performance, contention and end-to-end lifecycle assets for the Go **app-cloud**
(cloud drive) service. They are benchmark/acceptance tools, **not** part of
`go test`; route-level correctness stays in `app-go/app-cloud/tests`
(`go test ./...`). Standard JMeter 5.6.3 components only (no plugins).

Two families:

- **Performance / contention** on seeded DB-backed data (uids 10001..10100):
  `load.jmx` (sustained read mix + empty-folder lifecycle),
  `stress.jmx` (read-only ramp), `concurrency.jmx` (quota stampede +
  upload-init cap race).
- **Real end-to-end lifecycle** on dedicated empty uids:
  `media.jmx` (uid 10102; real MP4/doc presigned PUT to MinIO, raw
  download byte-compare, preview extraction, HLS lazy packaging + anonymous
  playlist/segment fetch, soft delete, purge) and `journey.jmx` (uid
  10101; 80 steps: folders, four upload variants incl. lazy presign/heartbeat/
  resume, detail/status/PATCH tags, workspaces + bindings + file expansion,
  process/reprocess enqueue, file & folder shares + public code/attest/access,
  refs, trash + batch endpoints, cleanup).

## Layout

```text
app-go/app-cloud/bench/
├── load.jmx / stress.jmx / concurrency.jmx   performance & contention plans
├── media.jmx           real upload -> download -> preview -> HLS watch -> purge
├── journey.jmx         broad user-facing lifecycle (80 steps)
├── assets/
│   ├── sample.mp4      640x360, 2.5 s, H.264 yuv420p + AAC, 254,224 B
│   ├── sample.txt      text/plain fixture (marker bench-doc-marker-7f3a9c), 186 B
│   └── journey-note.md text/markdown fixture (bench-journey-marker-4d2e8b), 173 B
├── analyze.py          stdlib JTL analyzer + SLO / upload-cap gates (exit 1 on fail)
├── bench.properties    single source of defaults (target, weights, SLOs, media/journey)
├── run.ps1 / run.sh    JMeter -> HTML dashboard -> analyze.py (non-zero exit on failure)
├── seed/
│   ├── seed-cloud-data.sql  re-runnable seed: 10001..10100 read data + empty 10101/10102
│   └── uids.csv             X-Uid pool for load/stress (10001..10100)
├── README.md
└── .gitignore          results/  *.jtl  *.log
```

Each run writes to `results/<scenario>-<timestamp>/` (git-ignored) or a fresh
`-ResultDir` / `--result-dir`: `results.jtl` (raw JTL), `jmeter.log`,
`html/index.html` (dashboard), `summary.txt` (analyzer output).

## What changed

| Old / gap | Now | Why |
|---|---|---|
| `app-cloud-read.jmx` only asserted 200 and used wrong `?limit=` | `load.jmx` + `stress.jmx` with JSON body assertions and real `page`/`pageSize` | Old read plan was not verifying responses and did not test the real list query. |
| `app-cloud-quota.jmx` | quota in read mix + stampede in `concurrency.jmx` | Quota must have no `error` field and be driven by same-uid contention. |
| `app-cloud-search.jmx` | keyword search in load/stress | `/cloud/search` is keyword/name search, not semantic. Semantic requires Search capability and is excluded. |
| `app-cloud-upload-init.jmx` | bounded cap race in `concurrency.jmx` | Per-uid cap 5 -> 12 synchronized threads expect 5x200 + 7x429; sustained init only floods 429 + in-flight reservations. |
| `loadtest.properties` | `bench.properties` | One source of truth for target, shape, weights, SLOs and media/journey settings. |
| `seed-real-file.ps1` (needed edge token) | deleted; byte flows in `media.jmx` / `journey.jmx` | Real PUT/download/preview/HLS/purge now run directly against app-cloud + MinIO + Redis + ffmpeg. |
| No lifecycle coverage | `media.jmx` + `journey.jmx` + fixtures + dedicated uids + new script flags | Real byte paths, shares/refs/workspaces/batch/trash now have executable assertions. |
| Seed not re-runnable after journey | seed clears shares/refs/workspaces/derived/cleanup/vector/quota, detaches `cloud_folders.parent_id`, then deletes files/folders for 10001..10100 + 10101/10102 | Nested journey folders previously tripped FK 1451; dedicated uids must start empty. |

New script options: `-MediaUid / -JourneyUid / -HlsBaseUrl / -HlsMaxPolls`
(bash `--media-uid / --journey-uid / --hls-base-url / --hls-max-polls`) and
scenarios `media` / `journey`. New properties: `mediaUid=10102`,
`journeyUid=10101`, `mediaVideoAsset`, `mediaDocAsset`,
`journeyNoteAsset`, `hlsBaseUrl=http://127.0.0.1:19000/drive-videos`,
`hlsMaxPolls=120`, `hlsPollIntervalMs=500`. Fixture sizes are read from the
files at runtime (ignored JSR223 init sampler), not hardcoded.

## Prerequisites

Common:

- **Apache JMeter 5.6.3** + JDK 17+ (`jmeter` on PATH, or `-Jmeter` /
  `--jmeter` / `BENCH_JMETER`; validated with Java 21). **Python 3.8+** stdlib
  only (`-Python` / `--python` / `BENCH_PYTHON`; validated 3.12).
- **app-cloud** reachable directly; default `http://127.0.0.1:8007` (live runs
  used `http://127.0.0.1:18007`). `-Protocol https` + truststore for TLS.
- **Disposable environment only.** Direct app-cloud trusts `X-Uid`; plans send
  it themselves. Never run against production or an exposed app-cloud. No
  login/token, APISIX or OpenResty is involved.
- **MySQL** to seed load/stress/concurrency. `/cloud/quota` needs a working
  app-pay membership/catalog dependency (stub is fine); on failure app-cloud
  returns 200 + `error`, and the quota assertion fails on that field.

For `media` / `journey`:

- **Real MinIO + Redis**, app-cloud with **HLS enabled** and **ffmpeg on PATH**
  (live run: `APPCLOUD__PIPELINE__ENABLED=false`, `MONGO__URI=""`).
- **Anonymous HLS base** `hlsBaseUrl=http://127.0.0.1:19000/drive-videos`
  (live bucket exposes only the `hls/*` prefix anonymously; source objects
  stay private). Use `127.0.0.1`, not `localhost`/`::1` (bucket policy
  SourceIp allows 127.0.0.1/32). Playlist URL = `hlsBaseUrl + playlistUrl`;
  segment URIs are resolved relative to the playlist URL.
- **Dedicated empty uids**: 10101 = journey, 10102 = media (created by seed).
- **Runtime fixes**: `PATCH /cloud/video/{uuid}` must persist `tags`; workspace
  folder binding `includeSubfolders=false` must exclude child-folder files.
  Journey asserts both real behaviors (older binaries fail those two steps).
- **Share code storage**: with an encryption key, `extraction_code` stores
  `enc:v1:...` (~50 chars); without one it stores PBKDF2 `p1:<salt>:<key>`
  (~69 chars). `cloud_shares.extraction_code` must accept >=69 chars
  (`VARCHAR(255)`). The first journey run hit
  `Error 1406: Data too long for column 'extraction_code'` on the old
  `VARCHAR(64)` schema; live DB was widened and fresh DDL/migration is owned
  by route-tests. If schema is still 64 chars and no key is configured, share
  creation returns a real 500 and journey fails there.
- `assets/sample.mp4` is 640x360, 2.5 s, H.264 yuv420p + AAC. To regenerate:
  `ffmpeg -y -f lavfi -i testsrc=size=640x360:rate=25 -f lavfi -i sine=frequency=440 -t 2.5 -c:v libx264 -pix_fmt yuv420p -c:a aac -movflags +faststart assets/sample.mp4`.
  A >=720p source produces an ABR master; the playlist sampler follows
  `#EXT-X-STREAM-INF` -> first variant automatically, though the default
  640x360 fixture exercises single-rendition `index.m3u8` only.

## Seeding

`seed/seed-cloud-data.sql` targets `mind_base` and is **destructive for uids
10001..10100 and dedicated uids 10101/10102**. It clears shares, refs,
workspace bindings/workspaces, derived usage, AI cleanup outbox, vector tasks,
quota rows, files and folders for those uids, then recreates:

- for 10001..10100: root folder `perf-folder-<n>` (`video_count=100`), 100 active
  files inside it, 10 active root files, 10 soft-deleted trash files;
- empty dedicated users 10101 (journey) and 10102 (media).

```powershell
Get-Content .\seed\seed-cloud-data.sql -Raw | mysql -h 127.0.0.1 -P 3306 -u root -p mind_base
```

```bash
mysql -h 127.0.0.1 -P 3306 -u root -p mind_base < seed/seed-cloud-data.sql
```

Verification SELECTs expect: `seed_users=100`, `dedicated_scenario_users=2`,
`seed_folders=100`, `folder_files=10000`, `root_files=1000`,
`trash_files=1000`, `folders_with_video_count_100=100`.

Notes: seed deletes `cloud_quota` rows, so no separate quota reset is needed.
App-cloud L1 caches can hold pre-seed lists for ~15 s (folders 15 s, files 5 s,
search 10 s): wait or restart after re-seeding. Read-mix rows have no MinIO
objects (DB-backed reads only). Green media/journey runs clean up after
themselves and can repeat on the same uid; re-run the seed after a **failed**
run to start from empty dedicated uids. Soft-deleted/revoked rows accumulate
until seed (see *Safety*).

## Performance suite (load / stress / concurrency)

### Read mix (`load.jmx` and `stress.jmx`)

Each loop iteration picks one weighted action (ignored JSR223 `_pick action`)
and runs that action's sampler + assertions. Weights are relative; 0 disables.

| Action / label | Request | Default weight | Assertions |
|---|---|---:|---|
| `GET /health` | `GET /health` | 5 | 200; `status=="ok"`, `service=="app-cloud"`. |
| `GET /cloud/folders` | `GET /cloud/folders` | 20 | 200; `folders` array; recursively id>0, name string, video_count>=0, parent_id key, children array. |
| `GET /cloud/videos` | `GET /cloud/videos?page=1&pageSize=<limit>` | 30 | 200; videos array; total>=len; page==1; pageSize>0; len<=pageSize; hasMore bool; item fields upload_uuid/original_name/mime_type/file_size/asr_status/vector_status. |
| `GET /cloud/quota` | `GET /cloud/quota` | 15 | 200; **non-empty `error` fails**; quota>0; used>=0; pending>=0; non-empty tier. |
| `GET /cloud/trash` | `GET /cloud/trash?page=1&pageSize=<limit>` | 15 | 200; items array; total>=len; upload_uuid/original_name/file_size/mime_type + non-null deleted_at/purge_at. |
| `GET /cloud/search` | `GET /cloud/search?q=<searchQuery>` | 10 | 200; results array; total==len; len<=50; item shape as videos; with `requireSearchHits=true` (default) requires hits (seed hint otherwise). |
| `POST /cloud/folders` + `DELETE /cloud/folders/{id}` | create `bench-<uuid>` then delete by extracted id | 5 load; 0 stress | POST 201 (id>0, name `bench-*`, parent_id null, video_count 0); DELETE 200 (deleted true, affectedFiles 0). Empty root folders only. |

`load.jmx`: **20 threads, 10 s ramp, 60 s** (scheduler on) — full weighted mix incl.
create/delete empty folder. `stress.jmx`: **200 threads, 180 s ramp, 300 s**
— read-only (no create/delete); use analyzer Timeline + HTML dashboard to find
the latency knee / error onset. Keep duration > ramp (scripts warn); tune with
`loadThreads/loadRamp/loadDuration` or `stressThreads/stressRamp/stressDuration`,
weights, `limit`, `searchQuery`, `requireSearchHits`, `uidsFile`. Groovy
compilation warms up in ~1–3 s; a tiny <3 s smoke run can record no samples.

### `concurrency.jmx` — synchronized contention

Quota stampede (30 threads, uid 10001, 3 rounds) and upload-init cap race
(12 threads, uid 10002, 1 round, init `bench-race-<uuid>.mp4` / 1 MiB /
`video/mp4`). Synchronization is a JSR223 PreProcessor using a JDK
`CyclicBarrier` sized from the scenario property (JMeter's static Synchronizing
Timer cannot follow `-JquotaThreads`/`-JuploadThreads`). Clean cap race
expects **5x200 + 7x429** on a fresh uid; 429 detail must mention `concurrent`;
200 body has uploadUuid/sessionUuid/minioUploadId/chunkCount/chunkSize/presignedUrls.
Assertions use Ignore Status so expected 429 is `success=true`. Analyzer cap
check (`--upload-cap 5`) enforces accepted<=cap, rejected>=threads-cap and no
other status; re-running on the same uid within the 1 h session reservation
window yields fewer accepted (still pass) — use a fresh `-UploadUid` for a
clean 5/7. Accepted inits leave only Redis reservations/MinIO multipart
orphans (no DB rows); TTL 1 h / orphan grace 48 h.

## `media.jmx` — real upload / download / HLS watch

Two thread groups run in parallel, each **1 thread x 1 loop**, `X-Uid = mediaUid`
(default 10102): `media-video` and `media-doc`.

### `media-video` (MP4: upload -> raw -> preview -> HLS -> purge)

1. `POST /cloud/upload/init (media video)` — 200; uploadUuid/sessionUuid/
   minioUploadId non-empty; chunkCount>=1; chunkSize>0; presignedUrls non-empty
   with URLs. Extracts uploadUuid + first presigned URL.
2. `PUT presigned chunk (media video)` — JSR223 real HttpURLConnection PUT
   of full `assets/sample.mp4` (254,224 B) to MinIO; HTTP 200 + `ETag`
   (quotes stripped, stored); response bytes = 254,224.
3. `POST /cloud/upload/{uuid}/complete (media video)` — `parts:[{PartNumber:1,ETag}]`;
   200; uploadUuid matches; status=="completed"; etag non-empty.
4. `GET /cloud/video/{uuid} (media detail)` — 200; original `bench-media-*.mp4`;
   file_size == fixture; video/mp4; folder_id null; asr_status "not_supported";
   vector_status string; vector_chunk_count number.
5. `GET /cloud/video/{uuid}/raw (media raw)` — 200; url http; viewMode
   "video"; video/mp4; fileName/size; expiresIn>0; extract url.
6. `GET presigned raw URL (media download)` — JSR223 GET raw grant; 200;
   bytes **equal fixture byte-for-byte** (length + `Arrays.equals`).
7. `GET /cloud/video/{uuid}/preview (media video)` — 200; upload_uuid;
   fileName; video/mp4; vectorizable false; preview string; docMeta key;
   offset 0; limit>0; totalChars>=0; hasMore bool; nextOffset key.
8. `GET /cloud/video/{uuid}/hls (media poll)` — While Controller polls
   every `hlsPollIntervalMs` (500 ms), max `hlsMaxPolls` (120 = 60 s). Each
   poll 200; JSR223 assertion: ready bool, status string; queued/processing
   retry; ready==true requires status "ready", `playlistUrl` starting `/hls/`,
   positive expiresIn; failed/unsupported/disabled/not_started fail
   immediately; timeout fails with attempts/last status. Label repeats until
   ready (4 samples, ~1.9 s in the recorded run).
9. `GET HLS playlist (media)` — JSR223 GET `hlsBaseUrl + playlistUrl`
   anonymously; 200; starts `#EXTM3U`, contains `#EXTINF`; master playlist
   (`#EXT-X-STREAM-INF`) -> fetch first variant; resolve first non-comment
   segment URI relative to media playlist URL; store it (recorded: 172 B,
   212 ms).
10. `GET HLS first segment (media)` — JSR223 GET resolved URI; 200; non-empty;
    `.ts` (or first byte 0x47): >=188 B and first byte == `0x47` MPEG-TS sync;
    m4s/mp4: >=8 B (recorded `seg-00000.ts` 266,396 B, video/mp2t, 77 ms).
11. `DELETE /cloud/video/{uuid} (media video trash)` — 200; deleted true;
    uploadUuid matches.
12. `DELETE /cloud/trash/{uuid} (media video purge)` — 200; purged true;
    `upload_uuid` matches (snake_case here vs camelCase uploadUuid on video
    delete). Purge is synchronous: MinIO source + HLS assets, DB rows, quota.

### `media-doc` (text/plain: preview extraction + inline raw + download + purge)

1. `POST /cloud/upload/init (media doc)` — 200; non-lazy shape; extracts
   uploadUuid + presigned URL.
2. `PUT presigned chunk (media doc)` — JSR223 PUT `assets/sample.txt`
   (186 B, text/plain); 200 + ETag.
3. `POST /cloud/upload/{uuid}/complete (media doc)` — 200; completed.
4. `GET /cloud/video/{uuid}/preview (media doc)` — 200; upload_uuid;
   `bench-doc-*.txt`; text/plain; vectorizable true; preview **equals the full
   `sample.txt` text** (including `bench-doc-marker-7f3a9c`); totalChars ==
   fixture text length; hasMore false; nextOffset null; offset 0.
5. `GET /cloud/video/{uuid}/raw (media doc)` — 200; viewMode "text";
   text/plain; fileName/size; inline `content` equals fixture text.
6. `GET presigned raw URL (media doc)` — JSR223 GET raw grant; 200; bytes
   equal fixture byte-for-byte.
7. `DELETE /cloud/video/{uuid} (media doc trash)` — 200; deleted true.
8. `DELETE /cloud/trash/{uuid} (media doc purge)` — 200; purged true.

Properties: `mediaUid`, `mediaVideoAsset`, `mediaDocAsset`,
`hlsBaseUrl`, `hlsMaxPolls`, `hlsPollIntervalMs`. HLS notes: poster/sprite
render errors are non-fatal and `posterUrl` is not asserted/fetched; with
pipeline disabled + Mongo off, purge succeeds synchronously (nil engine);
playlist/segment are fetched directly from MinIO public `hls/*` (no
cookie/X-Uid/OpenResty token), validating app-cloud's HLS state machine and
package layout, not the OpenResty token playback path.

## `journey.jmx` — broad user-facing lifecycle

One thread, **1 thread x 1 loop**, `X-Uid = journeyUid` (default 10101). On a
clean uid: 80 sequential samples / 80 unique labels = 74 HTTP samplers (70x200,
7x201, 1x403, 2x404) + 4 JSR223 presigned PUTs + 2 JSR223 presigned GETs. Every
HTTP step asserts exact status plus Groovy body fields; expected 403/404 use
Ignore Status so they record `success=true` and still assert `detail`.

Flow:

1. **Folders** — create root (201, id/name/video_count); PATCH rename (200,
   parent null); create child with `parentId` (201, parent matches); create
   refs-destination folder and an empty folder (201); DELETE empty folder (200,
   deleted true, affectedFiles 0).
2. **Uploads (4 real files)** — **A** MP4 in root via lazy flow: init
   `lazyPresign:true` (empty `presignedUrls` array) -> heartbeat (ack true) ->
   presign `chunks:[0]` (chunk 0 URL/size) -> resume (non-empty pendingChunks,
   extract `pendingChunks[0].url`) -> real JSR223 PUT -> complete (etag).
   **D** `assets/journey-note.md` (text/markdown) in child folder (standard
   init/PUT/complete; vectorizable, never processed -> deterministic workspace
   fixture). **B**, **C** fresh root MP4s (standard flow; B for process + trash,
   C for restore/empty-trash).
3. **Video detail/status/PATCH** — detail (folder_id, folderName = renamed,
   original_name, size, video/mp4, asr_status not_supported, vector fields;
   extract `aOriginalName`); status shape/enums; PATCH title `Journey Bench
   Title`, description, `tags:["bench","journey"]` -> asserts title/description/tags
   persisted and folder unchanged (requires tags fix).
4. **Workspaces** — create (201; empty bindings, counts 0), get, list contains
   id, PATCH rename/description. Bind root folder `includeSubfolders:false` ->
   `GET .../files` returns **[]** (MP4 not vectorizable; markdown is in child).
   Bind root folder `includeSubfolders:true` -> files exactly **[D]** (A
   excluded). Bind file D (3 bindings); delete binding; delete workspace; GET
   workspace after delete -> 404 detail.
5. **Process/reprocess** — reprocess fresh A (200, uploadUuid match, taskId
   non-empty); process fresh B (200, uploadUuid match); status again. Workspace
   expansion runs before these so A stays non-vectorizable during workspace
   assertions. With pipeline disabled this validates enqueue/response/status
   only (no embeddings/summary).
6. **File share + refs** — create share (201; code 1357, expiresInDays 1,
   maxDownloads 5, legal/contentReview acks; target_type file; has_code true;
   token/share_url; is_revoked false; moderation_status; ids are not assumed);
   list shares; PATCH code to 2468; public wrong code 0000 -> 403 detail;
   public locked info -> 200 requiresCode true, authorized false, challenge,
   no file metadata; public code 2468 -> 200 authorized, fileName/size/mime,
   challenge; attest (challenge + fingerprint `benchjourneyfp0001`) -> 200
   ticket/expiresIn; access with `X-Fp`/`X-Ticket` + code 2468 + download true
   -> 200 presigned URL/video/fileName/fileSize; JSR223 download equals
   fixture; POST refs (token + code + fresh targetFolderId -> saved 1); list
   refs?folderId=... -> exactly 1 alive ref (sourceUploadUuid, name, size,
   mime, shareId, folderId); ref raw grant -> JSR223 download equals fixture;
   delete ref; list refs empty; revoke share; public info -> 404.
7. **Folder share** — create folder share (201; target_type folder, folder_id
   match, has_code false, token); list folder shares; public folder info (200;
   targetType folder, no code, authorized, folderName = renamed, files contains
   A and nested D by name, truncated false; extract challenge +
   `files[0].fileId`); attest; access `{"fileId":<files[0].fileId>,"download":false}`
   -> 200 presigned URL + valid viewMode/mime/fileName/size (member order is
   not contractually fixed, so the assertion is generic); revoke; public info
   -> 404.
8. **Trash/batch/cleanup** — A delete -> restore -> delete again; batch delete
   B,C,D (200 succeeded 3, failed 0, order/ok/upload_uuid); trash contains
   A,B,C,D; batch restore B,C,D (3/0); batch delete B,C (2/0); single purge A;
   batch purge B (1/0); restore C -> delete C; empty trash (purged>=1); delete
   D -> single purge D; trash again empty (items [], total 0); delete child
   folder, root folder, refs-destination folder (each 200 deleted true,
   affectedFiles 0).

Ordering baked in: workspaces before process/reprocess; A/B fresh for
reprocess/process; D never processed; refs deleted before share revoke; trash
empty before folder deletion; codes 1357 -> 2468 -> wrong 0000. JTL label list
is under *Real results and labels*.

## Running

From `app-go/app-cloud/bench@@.

```powershell
# performance suite
.\run.ps1 -Scenario load -Port 18007
.\run.ps1 -Scenario stress -Port 18007 -Threads 200 -Ramp 180 -Duration 300
.\run.ps1 -Scenario concurrency -Port 18007            # fresh upload uid if 10002 reserved: -UploadUid 10003

# real media lifecycle (uid 10102) and journey lifecycle (uid 10101)
.\run.ps1 -Scenario media -Port 18007
.\run.ps1 -Scenario journey -Port 18007
.\run.ps1 -Scenario media -Port 18007 -MediaUid 10102 -HlsBaseUrl http://127.0.0.1:19000/drive-videos -HlsMaxPolls 120

# self-signed HTTPS listener
.\run.ps1 -Scenario load -Port 8443 -Protocol https -Truststore C:\certs\dev-truststore.p12 -TruststorePassword changeit
```

```bash
./run.sh load --port 18007
./run.sh stress --port 18007 --threads 200 --ramp 180 --duration 300
./run.sh concurrency --port 18007 --upload-uid 10003
./run.sh media --port 18007
./run.sh journey --port 18007
./run.sh media --port 18007 --hls-base-url http://127.0.0.1:19000/drive-videos --media-uid 10102
```

Scenario may be first positional or `--scenario`; `./run.sh --help` lists all flags.
`-HostName` (alias `-Host`) / `--host`; `-ResultDir` / `--result-dir` must be
new or empty; `-NoAnalyze` skips the gate. Both scripts load
`bench.properties` via `-q`, resolve fixture paths to absolute paths, pass
effective values as `-J` overrides, tee analyzer output to `summary.txt` and
exit with the analyzer code.

| PowerShell | Bash | Meaning / default |
|---|---|---|
| `-Scenario` | `--scenario` / `-s` / positional | load (default) | stress | concurrency | media | journey. |
| `-HostName`, `-Port`, `-Protocol` | `--host`, `--port`, `--protocol` | target; defaults 127.0.0.1, 8007, http. |
| `-Threads`, `-Ramp`, `-Duration` | `--threads/-t`, `--ramp/-r`, `--duration/-d` | load 20/10/60; stress 200/180/300; concurrency uses `-Threads` as quota threads if given; ignored (warned) for media/journey. |
| `-UidsFile` | `--uids-file` | load/stress X-Uid CSV (default seed/uids.csv). |
| `-Truststore`, `-TruststorePassword`, `-TruststoreType` | `--truststore`, `--truststore-password`, `--truststore-type` | self-signed TLS PKCS12/JKS; env fallbacks `BENCH_TRUSTSTORE*`. |
| `-ResultDir` | `--result-dir` | new/empty output dir; default results/<scenario>-<timestamp>. |
| `-QuotaUid`, `-UploadUid` | `--quota-uid`, `--upload-uid` | concurrency uids (default 10001, 10002). |
| `-QuotaThreads`, `-QuotaRounds` | `--quota-threads`, `--quota-rounds` | defaults 30, 3. |
| `-UploadThreads`, `-UploadRounds` | `--upload-threads`, `--upload-rounds` | defaults 12, 1. |
| `-UploadFileSize`, `-UploadCap` | `--upload-file-size`, `--upload-cap` | init bytes (1048576); expected cap for analyzer upload checks (5; 0 disables). |
| `-MediaUid`, `-JourneyUid` | `--media-uid`, `--journey-uid` | scene uids; defaults 10102, 10101. |
| `-HlsBaseUrl`, `-HlsMaxPolls` | `--hls-base-url`, `--hls-max-polls` | anonymous MinIO HLS base; poll cap (default 120 x 500 ms). |
| `-ErrorRateMax`, `-P95MaxMs`, `-LabelP95MaxMs`, `-P99MaxMs`, `-BucketSeconds` | `--error-rate-max`, `--p95-max-ms`, `--label-p95-max-ms`, `--p99-max-ms`, `--bucket-seconds` | analyzer gates / timeline bucket override. |
| `-NoAnalyze` | `--no-analyze` | skip analyze.py. |
| `-Jmeter`, `-Python` | `--jmeter`, `--python` | tool overrides; env `BENCH_JMETER`, `BENCH_PYTHON` / `PYTHON`. |

### Direct JMeter / analyzer usage

```bash
# from app-go/app-cloud/bench (relative assets/uids CSV resolve from cwd)
jmeter -n -t media.jmx -q bench.properties -l results/media.jtl -j results/media.log \
  -Jhost=127.0.0.1 -Jport=18007 -Jprotocol=http -JmediaUid=10102 \
  -JmediaVideoAsset="$PWD/assets/sample.mp4" -JmediaDocAsset="$PWD/assets/sample.txt" \
  -JhlsBaseUrl=http://127.0.0.1:19000/drive-videos -JhlsMaxPolls=120

jmeter -n -t journey.jmx -q bench.properties -l results/journey.jtl -j results/journey.log \
  -Jhost=127.0.0.1 -Jport=18007 -Jprotocol=http -JjourneyUid=10101 \
  -JmediaVideoAsset="$PWD/assets/sample.mp4" -JjourneyNoteAsset="$PWD/assets/journey-note.md"

python analyze.py --jtl results/media.jtl --scenario media
python analyze.py --jtl results/journey.jtl --scenario journey
```

Do not omit `-q bench.properties` (it configures JTL columns + defaults).
From another directory pass absolute fixture/CSV paths. Every property is
overridable with `-J<name>=<value>`. Truststore wiring as before
(`-Djavax.net.ssl.trustStore...`; use env vars rather than command-line
passwords; cert SAN must cover the host).

### Analyzer gate semantics

Samples = JTL rows; Errors = rows with JMeter `success=false`. Expected upload-init
429s and journey's expected 403/404s use Ignore Status and are `success=true`.
HLS polling rows are ordinary samples (one per poll, label repeats).
Throughput = samples / wall window. Percentiles = nearest-rank elapsed ms
(overall + per label, p50/p95/p99/max). Timeline = per `bucketSeconds` (default
15 s): active threads, samples, req/s, errors, p50/p95/p99. Default gates:
overall error rate <= `errorRateMax` (1%); **per-label** error rate <= same;
overall p95 <= `p95MaxMs` (2000 ms); per-label p95 <= `labelP95MaxMs`
(3000 ms); overall p99 <= `p99MaxMs` (5000 ms; 0 disables); concurrency-only
upload-cap checks. Failure -> exit 1; bad input -> 2; all pass -> 0 (scripts
propagate). Thresholds are environment targets, not universal constants. Media
and journey are single-run functional walks (except HLS polls), so their p95
is dominated by one real MinIO PUT/download and is not sustained throughput.

## Coverage matrix — all app-cloud routes

Legend: **P** = load/stress/concurrency; **M** = media.jmx; **J** = journey.jmx.
A cell with a check mark means exercised with real status + body assertions.
"Route tests" means covered by `app-go/app-cloud/tests` (`go test ./...`), not
by these JMeter plans.

For a route-by-route audit that maps all 74 registered routes to exact test
functions, coverage depth and measured JTL values (including the 24 routes not
benchmarked here and residual gaps), see [../ROUTE_COVERAGE.md](../ROUTE_COVERAGE.md).

### Ops / internal (not user-facing; route tests / ops)

| Route | P | M | J | Notes |
|---|:-:|:-:|:-:|---|
| `GET /health` | ✅ | – | – | read mix (5% weight). |
| `GET /metrics` | – | – | – | Prometheus exposition, cluster-internal; scrape path not benchmarked. |
| `GET /internal/cloud/reconcile` | – | – | – | internal ops; route tests. |
| `POST /internal/cloud/minio/events` | – | – | – | MinIO webhook; route tests. |
| `GET /internal/cloud/orphans`, `POST /internal/cloud/orphans/delete` | – | – | – | internal orphan admin; route tests. |
| `GET` / `POST /internal/cloud/avatar` | – | – | – | internal avatar endpoints; route tests. |
| `GET /internal/cloud/admin-review/shares/:share_id/files/:file_id/preview` | – | – | – | admin controlled preview; route tests. |

### Upload / MinIO data plane

| Route | P | M | J | Notes |
|---|:-:|:-:|:-:|---|
| `POST /cloud/upload/init` | ✅ | ✅ | ✅ | P: cap race (200/429 only). M: video + doc non-lazy. J: A lazy (empty presignedUrls) + D/B/C non-lazy. |
| `POST /cloud/upload/{uuid}/presign` | – | – | ✅ | J: A chunk 0 URL/shape. |
| `POST /cloud/upload/heartbeat` | – | – | ✅ | J: ack true. |
| `POST /cloud/upload/{uuid}/resume` | – | – | ✅ | J: pendingChunks[0].url then real PUT. |
| `POST /cloud/upload/{uuid}/complete` | – | ✅ | ✅ | status/etag/uploadUuid; M video/doc, J A/D/B/C. |
| Presigned MinIO PUT (data plane, not app-cloud route) | – | ✅ | ✅ | JSR223 real PUT; 200 + ETag + byte counts recorded. |

### Folders / files / search / quota

| Route | P | M | J | Notes |
|---|:-:|:-:|:-:|---|
| `GET /cloud/folders` | ✅ | – | – | recursive tree shape (P). |
| `POST /cloud/folders` | ✅ | – | ✅ | P empty root; J root/sub/refs dest/empty. |
| `PATCH /cloud/folders/:id` | – | – | ✅ | rename; parent stays null. |
| `DELETE /cloud/folders/:id` | ✅ | – | ✅ | P empty root; J empty/sub/root/refs dest; affectedFiles 0. |
| `GET /cloud/videos` | ✅ | – | – | root listing page/pageSize (P). |
| `GET /cloud/video/:uuid` | – | ✅ | ✅ | M detail; J A detail with folder fields. |
| `PATCH /cloud/video/:uuid` | – | – | ✅ | title/description/tags persist; folder unchanged (tags fix required). |
| `DELETE /cloud/video/:uuid` | – | ✅ | ✅ | soft delete to trash. |
| `POST /cloud/video/:uuid/process` | – | – | ⚠️ | J enqueue only (uploadUuid); pipeline disabled, no vectorization. |
| `POST /cloud/video/:uuid/reprocess` | – | – | ⚠️ | J enqueue only (taskId); pipeline disabled. |
| `GET /cloud/video/:uuid/status` | – | – | ✅ | J status shape before/after enqueue. |
| `GET /cloud/video/:uuid/preview` | – | ✅ | – | M video shape + text doc extracted text. |
| `GET /cloud/video/:uuid/raw` | – | ✅ | – | M video grant + inline doc text. |
| `GET /cloud/video/:uuid/hls` | – | ✅ | – | M queued -> ready; playlistUrl/expiresIn. |
| `POST /cloud/video/:uuid/hls/retry` | – | – | – | not benchmarked: needs forced HLS failure fixture; route tests. |
| `GET /cloud/quota` | ✅ | – | – | P quota without error; M/J verified post-run via API/DB (used/pending 0). |
| `GET /cloud/search` | ✅ | – | – | keyword/name only. |
| `GET /cloud/search/semantic` | – | – | – | not benchmarked: Search capability + app-ts semantic index required. |
| `GET /cloud/video/:uuid/summary` | – | – | – | not benchmarked: Summary capability + AI/Mongo required. |
| `GET /cloud/video/:uuid/similar` | – | – | – | not benchmarked: Search capability required. |

### Shares (owner + public)

| Route | P | M | J | Notes |
|---|:-:|:-:|:-:|---|
| `POST /cloud/video/:uuid/share` | – | – | ✅ | file share: code 1357, expiry, maxDownloads 5, acks, token/url. |
| `GET /cloud/video/:uuid/shares` | – | – | ✅ | contains created id/token/target_type. |
| `POST /cloud/folders/:id/share` | – | – | ✅ | folder share without code. |
| `GET /cloud/folders/:id/shares` | – | – | ✅ | folder share list. |
| `PATCH /cloud/shares/:id/code` | – | – | ✅ | code 1357 -> 2468. |
| `DELETE /cloud/shares/:id` | – | – | ✅ | revoke file + folder shares. |
| `GET /cloud/s/:token` (public) | – | – | ✅ | locked, wrong code 403, code info, revoked 404, folder info/files/challenge. |
| `POST /cloud/s/:token/attest` (public) | – | – | ✅ | challenge + fixed URL-safe fingerprint -> ticket/expiresIn (file + folder). |
| `POST /cloud/s/:token/access` (public) | – | – | ✅ | file download grant + real bytes; folder member grant via fileId; X-Fp/X-Ticket. |

### Refs

| Route | P | M | J | Notes |
|---|:-:|:-:|:-:|---|
| `POST /cloud/refs` | – | – | ✅ | saves file share into fresh targetFolderId; saved 1. |
| `GET /cloud/refs` | – | – | ✅ | folderId filter: exactly 1 alive ref + fields; empty after delete. |
| `GET /cloud/refs/:id/raw` | – | – | ✅ | presigned grant; real bytes downloaded == fixture. |
| `DELETE /cloud/refs/:id` | – | – | ✅ | deleted true. |

### Workspaces

| Route | P | M | J | Notes |
|---|:-:|:-:|:-:|---|
| `GET /workspaces` | – | – | ✅ | list contains created workspace id. |
| `POST /workspaces` | – | – | ✅ | 201; id/name/description/empty bindings/counts/createdAt. |
| `GET /workspaces/:id` | – | – | ✅ | 200 shape; 404 detail after delete. |
| `PATCH /workspaces/:id` | – | – | ✅ | rename + description. |
| `DELETE /workspaces/:id` | – | – | ✅ | deleted true; hidden afterwards. |
| `POST /workspaces/:id/bindings` | – | – | ✅ | folder false/true + file binding; shape/order. |
| `DELETE /workspaces/:id/bindings/:bindingId` | – | – | ✅ | deleted true. |
| `GET /workspaces/:id/files` | – | – | ✅ | false -> []; true -> exactly [D]; vectorizable/status fields. |

### Trash / batch

| Route | P | M | J | Notes |
|---|:-:|:-:|:-:|---|
| `GET /cloud/trash` | ✅ | – | ✅ | P page shape; J contains A/B/C/D, then empty after cleanup. |
| `POST /cloud/trash/:uuid/restore` | – | – | ✅ | restore A and C; restored true + snake_case upload_uuid. |
| `DELETE /cloud/trash/:uuid` | – | ✅ | ✅ | M video/doc purge; J A/D purge; purged true + upload_uuid. |
| `DELETE /cloud/trash` | – | – | ✅ | empty; purged >= 1; final trash empty. |
| `POST /cloud/videos/batch-delete` | – | – | ✅ | B,C,D then B,C; succeeded/failed/results order/ok/upload_uuid. |
| `POST /cloud/trash/batch-restore` | – | – | ✅ | B,C,D; succeeded 3 failed 0. |
| `POST /cloud/trash/batch-purge` | – | – | ✅ | B; succeeded 1 failed 0. |

### Internal AI / cloud M2M (all not benchmarked; route tests)

All under `/internal/cloud` behind `RequireInternalKey + RequireInternalUID`
(service-to-service API-key surface, not exposed through the user edge):

| Route | Reason |
|---|---|
| `GET /internal/cloud/summary`, `GET /internal/cloud/similar` | AI capability + internal key; pipeline/LLM disabled. |
| `GET /internal/cloud/document-text` | app-ts ingest path; Mongo disabled. |
| `GET /internal/cloud/kg/documents`, `GET /internal/cloud/kg/document` | app-ts RAG/KG path. |
| `POST` / `GET /internal/cloud/folders`; `POST` / `PUT` / `GET` / `DELETE /internal/cloud/files` | internal M2M CRUD/upload surface. |
| `GET` / `POST /internal/cloud/avatar` | internal avatar. |
| `GET /internal/cloud/orphans`, `POST /internal/cloud/orphans/delete`, `GET /internal/cloud/reconcile`, `POST /internal/cloud/minio/events`, `GET /internal/cloud/admin-review/.../preview` | internal ops/admin. |

### What is deliberately not covered / not doable in this JMeter bench

- **Gateway/edge**: APISIX forward-auth/key-auth, rate limits, OpenResty routing
  and the OpenResty HLS-token/cookie playback flow are not exercised; plans hit
  app-cloud directly with `X-Uid`. Media fetches HLS directly from MinIO's
  public `hls/*` prefix (no cookie/gateway).
- **Browser playback**: HLS.js/MSE, ABR switching, seeking, Range requests,
  poster/thumbnails and full segment-sequence playback are out of scope.
  Default 640x360 fixture is single-rendition (no ABR master exercised).
- **AI/data enrichment**: ASR, OCR, parsing, chunking, embeddings, vector
  search, summaries, similar-files, RAG quality are out of scope (pipeline
  disabled, Mongo empty). process/reprocess validate enqueue + status only.
- **Upload edge cases**: single-chunk fixtures (<10 MiB); no multi-part
  (>10 MiB / multiple PartNumbers), no 5 GiB/large-file timing, no mid-upload
  interruption retry (resume is called before PUT), no size/MIME-mismatch
  negative complete; cap/rate-limit behavior lives in concurrency.jmx.
- **Fixtures**: MP4 H.264/AAC 640x360 2.5 s only; docs text/plain only;
  markdown is uploaded + bound in workspace but not previewed/raw-downloaded;
  no image/PDF/Office extraction.
- **Share edge cases**: fixed codes 1357 -> 2468 and one wrong-code 0000; no
  expiry boundary, maxDownloads exhaustion, moderation/banned, admin review,
  code-less file share, or folder share with code. Browser attestation JS is
  simulated with a fixed URL-safe fingerprint + server-issued challenge; server
  verify/ticket enforcement is tested, bot heuristics are not.
- **Workspaces**: one root folder binding false/true, one file binding, one
  binding delete/workspace delete; no large/deep trees, cycles or scale.
- **Membership/pay tiers**, trash retention sweeper, and non-covered 4xx
  mappings remain route-test/integration territory.

## Real results and labels

Validated on **2026-12-21** against the local live stack: app-cloud
`http://127.0.0.1:18007` (direct), MySQL `127.0.0.1:3307` (`mind_base`), MinIO
`http://127.0.0.1:19000` (bucket `drive-videos`), Redis 16379, pay stub 18098,
HLS enabled with ffmpeg on PATH, `APPCLOUD__PIPELINE__ENABLED=false`, `MONGO__URI=""`;
JMeter 5.6.3 + Java 21, Python 3.12; dedicated empty uids 10102 (media) /
10101 (journey). Result artifacts are git-ignored but present locally under
`bench/results/`.

| Scenario | Result dir | Command | Samples / labels | Errors | Analyzer checks | Window | p95 / p99 | Result |
|---|---|---|---:|---:|---|---:|---|---|
| media | `results/media-10102/` | `./run.sh media --port 18007 --result-dir results/media-10102` (also validated via `.\run.ps1 -Scenario media -Port 18007 -ResultDir ...\results\media-10102`) | 23 / 20 (HLS poll x4) | 0 | 43/43 PASS | 4.14 s | 379 ms / 380 ms | **PASS** |
| journey | `results/journey-10101/` | `./run.sh journey --port 18007 --result-dir results/journey-10101` (also validated via `.\run.ps1 -Scenario journey -Port 18007 -ResultDir ...\results\journey-10101`; latest artifact is the rebuilt-binary PBKDF2/no-key run) | 80 / 80 | 0 | 163/163 PASS | 4.49 s | 69 ms / 298 ms | **PASS** |

Earlier performance-suite runs are preserved under `bench/results/`:
`load-20x60` (lead's recorded run: 21,180 samples, 0 errors),
`concurrency-30x3-12x1` (quota stampede 30x3 + upload-init cap race 5x200 +
7x429), `stress-100x120`. They use the same runner/analyzer and were not
re-run by this README update.

**Media** recorded run: status 200x23; video PUT 254,224 B / 379 ms; doc PUT 186 B
/ 380 ms; both presigned downloads equal fixtures; doc preview equals
`sample.txt`; HLS ready after 4 polls (~2 s): playlist `index.m3u8` 172 B /
212 ms, first segment `seg-00000.ts` 266,396 B @ video/mp2t / 77 ms with first
byte 0x47; video purge 61 ms, doc purge 57 ms. After the run uid 10102:
root/trash empty, quota used=0/pending=0, no active `cloud_files` rows, no
MinIO objects under 10102.

**Journey** latest recorded run (rebuilt binary with the startup `extraction_code`
migration, **no encryption key** so the PBKDF2 `p1:` path is exercised; earlier
run.sh run before the final rerun was 5.70 s / 14.04 req/s, also PASS): 80 samples,
0 errors, 17.80 req/s, overall p95 69 ms / p99 298 ms; status 200x70, 201x7,
403x1 (wrong code), 404x2 (deleted workspace, revoked share); slowest steps: PUT
of A 298 ms, root folder create 174 ms, share presigned download 86 ms, share
create 48 ms. After the run uid 10101: API trash total 0, folders [], workspaces
[], refs 0, quota used=0/pending=0, active `cloud_files` 0, no MinIO objects
under 10101. MySQL `cloud_shares` rows for 10101 include a **69-character
`p1:` PBKDF2 value and a NULL code**, confirming the widened `varchar(255)`
column round-trips the fallback hash on real MySQL.
Expected soft-deleted/revoked audit rows remain in MySQL until re-seed: per
green journey run 4 soft-deleted folders (empty, sub, root, refs dest),
1 soft-deleted workspace, 2 revoked shares (file + folder), 1 deleted ref.
After two green journey runs the live DB showed `files=0`, `folders=8`
(soft-deleted), `workspaces=2` (soft-deleted), `shares=4` (revoked),
`refs=2` (deleted), `quota_used=0`. MinIO `drive-videos/` had no
10101/10102 directories (an unrelated `hls/10001` directory from an earlier
lead smoke test was not created by these plans).

Runtime defect found and fixed during validation: the first journey run got
**HTTP 500** on `POST /cloud/video/{uuid}/share` —
`Error 1406 (22001): Data too long for column 'extraction_code'`. With no
encryption key configured the PBKDF2 fallback `p1:<salt>:<key>` is ~69
chars, exceeding the old `VARCHAR(64)`. The live DB was widened to
`VARCHAR(255)`; fresh DDL/startup migration belongs to route-tests. The
green journey run above ran **without** an encryption key (PBKDF2 path).
Validation-only plan fix: expected 403/404 Response Assertions now use Ignore
Status, otherwise JMeter marks any 4xx failed even when status matches.

### Unique JTL labels — media (20 labels; 23 samples because HLS poll repeats)

```text
POST /cloud/upload/init (media video)
POST /cloud/upload/init (media doc)
PUT presigned chunk (media video)
PUT presigned chunk (media doc)
POST /cloud/upload/{uuid}/complete (media video)
POST /cloud/upload/{uuid}/complete (media doc)
GET /cloud/video/{uuid} (media detail)
GET /cloud/video/{uuid}/raw (media raw)
GET /cloud/video/{uuid}/raw (media doc)
GET presigned raw URL (media download)
GET presigned raw URL (media doc)
GET /cloud/video/{uuid}/preview (media video)
GET /cloud/video/{uuid}/preview (media doc)
GET /cloud/video/{uuid}/hls (media poll)          [4 samples: queued/processing -> ready]
GET HLS playlist (media)
GET HLS first segment (media)
DELETE /cloud/video/{uuid} (media video trash)
DELETE /cloud/video/{uuid} (media doc trash)
DELETE /cloud/trash/{uuid} (media video purge)
DELETE /cloud/trash/{uuid} (media doc purge)
```

### Unique JTL labels — journey (80 labels; 80 samples)

```text
POST /cloud/folders (journey root)
PATCH /cloud/folders/{id} (journey)
POST /cloud/folders (journey sub)
POST /cloud/folders (journey refs dest)
POST /cloud/folders (journey empty)
DELETE /cloud/folders/{id} (journey empty)
POST /cloud/upload/init (journey A lazy)
POST /cloud/upload/heartbeat (journey)
POST /cloud/upload/{uuid}/presign (journey)
POST /cloud/upload/{uuid}/resume (journey)
PUT presigned chunk (journey A)
POST /cloud/upload/{uuid}/complete (journey A)
POST /cloud/upload/init (journey note)
PUT presigned chunk (journey note)
POST /cloud/upload/{uuid}/complete (journey note)
POST /cloud/upload/init (journey MP4 B)
PUT presigned chunk (journey MP4)
POST /cloud/upload/{uuid}/complete (journey MP4 B)
POST /cloud/upload/init (journey MP4 C)
PUT presigned chunk (journey MP4 C)
POST /cloud/upload/{uuid}/complete (journey MP4 C)
GET /cloud/video/{uuid} (journey)
GET /cloud/video/{uuid}/status (journey)
PATCH /cloud/video/{uuid} (journey)
POST /workspaces (journey)
GET /workspaces/{id} (journey)
GET /workspaces (journey list)
PATCH /workspaces/{id} (journey)
POST /workspaces/{id}/bindings (journey folder no-sub)
GET /workspaces/{id}/files (journey no-sub)
POST /workspaces/{id}/bindings (journey folder sub)
GET /workspaces/{id}/files (journey sub)
POST /workspaces/{id}/bindings (journey file)
DELETE /workspaces/{id}/bindings/{bindingId} (journey)
DELETE /workspaces/{id} (journey)
GET /workspaces/{id} (journey gone)
POST /cloud/video/{uuid}/reprocess (journey)
POST /cloud/video/{uuid}/process (journey)
GET /cloud/video/{uuid}/status (journey after process)
POST /cloud/video/{uuid}/share (journey)
GET /cloud/video/{uuid}/shares (journey)
PATCH /cloud/shares/{id}/code (journey)
GET /cloud/s/{token}?code=0000 (journey wrong code)
GET /cloud/s/{token} (journey locked)
GET /cloud/s/{token}?code=2468 (journey info)
POST /cloud/s/{token}/attest (journey)
POST /cloud/s/{token}/access (journey)
GET presigned share URL (journey)
POST /cloud/refs (journey)
GET /cloud/refs?folderId=... (journey)
GET /cloud/refs/{id}/raw (journey)
GET presigned ref URL (journey)
DELETE /cloud/refs/{id} (journey)
GET /cloud/refs?folderId=... (journey empty)
DELETE /cloud/shares/{id} (journey file)
GET /cloud/s/{token} (journey revoked)
POST /cloud/folders/{id}/share (journey)
GET /cloud/folders/{id}/shares (journey)
GET /cloud/s/{token} (journey folder info)
POST /cloud/s/{token}/attest (journey folder)
POST /cloud/s/{token}/access (journey folder)
DELETE /cloud/shares/{id} (journey folder)
DELETE /cloud/video/{uuid} (journey A trash)
POST /cloud/trash/{uuid}/restore (journey A)
DELETE /cloud/video/{uuid} (journey A trash again)
POST /cloud/videos/batch-delete (journey B,C,D)
GET /cloud/trash (journey verify)
POST /cloud/trash/batch-restore (journey B,C,D)
POST /cloud/videos/batch-delete (journey B,C)
DELETE /cloud/trash/{uuid} (journey A purge)
POST /cloud/trash/batch-purge (journey B)
POST /cloud/trash/{uuid}/restore (journey C)
DELETE /cloud/video/{uuid} (journey C trash)
DELETE /cloud/trash (journey empty)
DELETE /cloud/video/{uuid} (journey D trash)
DELETE /cloud/trash/{uuid} (journey D purge)
GET /cloud/trash (journey empty verify)
DELETE /cloud/folders/{id} (journey sub)
DELETE /cloud/folders/{id} (journey root)
DELETE /cloud/folders/{id} (journey refs dest)
```

## Safety and cleanup

- Disposable environment only; never production. Direct app-cloud trusts
  `X-Uid`. Do not run plans concurrently against the same uids.
- `load`: creates/deletes empty `bench-<uuid>` root folders (soft-deleted rows
  remain). Seed clears them; manual:
  `DELETE FROM mind_base.cloud_folders WHERE uid BETWEEN 10001 AND 10100 AND name LIKE 'bench-%';`
  (only for empty folders, test DB, not while a test runs).
- `concurrency`: accepted inits reserve quota `pending` + Redis session/pending
  keys + MinIO multipart objects; nothing is completed, so no `cloud_files`
  or `used_bytes` movement. TTL 1 h, orphan sweeper grace 48 h, or discard
  the disposable env. Only clean Redis keys `mind-base:cloud:upload:*` /
  `mind-base:cloud:pending:*` in a test Redis.
- `stress`: read-only; safe to repeat; watch shared host resources.
- `media`: real MinIO objects + HLS assets for the media uid; green run
  purges them (quota returns to 0). After a failure, re-seed or purge via API;
  orphan sweeper handles leftovers (48 h). Orphaned HLS prefix for a purged
  file is removed synchronously by purge.
- `journey`: creates 4 temp files, 4 folders, 1 workspace + bindings,
  2 shares, 1 ref; green run leaves API state empty for 10101 + quota 0 and
  only soft-deleted/revoked rows in MySQL. Re-running on the same uid works
  (fresh uuids/names/tokens); re-seed for a fully clean DB or after a failed
  run. Do not run two journey/media runs on the same dedicated uid at once.
- Keep artifacts under `results/` or your own `-ResultDir` (git-ignored).
  Stop any local stub/mock HTTP servers used for validation.
