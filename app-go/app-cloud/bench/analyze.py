#!/usr/bin/env python3
"""Analyze a JMeter 5.6.3 CSV JTL produced by the app-cloud bench plans.

Stdlib only. Prints per-label samples/errors/throughput/percentiles, a
time-bucketed timeline (to locate the latency knee of stress runs), upload-init
cap accounting for the concurrency scenario, and enforces SLO thresholds.

Exit codes: 0 = all checks pass, 1 = at least one SLO/cap check failed,
2 = bad input (missing/unreadable/empty JTL, bad arguments).
"""
from __future__ import annotations

import argparse
import csv
import math
import sys
from collections import Counter, OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Tuple

UPLOAD_LABEL_PREFIX = "POST /cloud/upload/init"
UPLOAD_OK = "200"
UPLOAD_REJECTED = "429"


@dataclass
class Sample:
    ts_ms: float
    elapsed_ms: float
    label: str
    code: str
    message: str
    thread: str
    success: bool
    failure: str
    all_threads: Optional[int]


@dataclass
class Stats:
    n: int
    errors: int
    window_s: float
    p50: float
    p95: float
    p99: float
    min_ms: float
    max_ms: float
    avg_ms: float
    codes: Dict[str, int]

    @property
    def error_rate(self) -> float:
        return (self.errors / self.n) if self.n else 0.0

    @property
    def throughput(self) -> float:
        return (self.n / self.window_s) if self.window_s > 0 else 0.0


def percentile(sorted_vals: List[float], p: float) -> float:
    """Nearest-rank percentile (ceil(p/100 * n)); documented in the README."""
    n = len(sorted_vals)
    if n == 0:
        return 0.0
    rank = int(math.ceil(p / 100.0 * n))
    rank = min(max(rank, 1), n)
    return float(sorted_vals[rank - 1])


def summarize(samples: List[Sample], window_s: float) -> Stats:
    elapsed = sorted(s.elapsed_ms for s in samples)
    codes = Counter(s.code for s in samples)
    errors = sum(1 for s in samples if not s.success)
    n = len(samples)
    return Stats(
        n=n,
        errors=errors,
        window_s=window_s,
        p50=percentile(elapsed, 50),
        p95=percentile(elapsed, 95),
        p99=percentile(elapsed, 99),
        min_ms=elapsed[0] if elapsed else 0.0,
        max_ms=elapsed[-1] if elapsed else 0.0,
        avg_ms=(sum(elapsed) / n) if n else 0.0,
        codes=dict(codes),
    )


def parse_jtl(path: Path) -> List[Sample]:
    if not path.is_file():
        raise ValueError(f"JTL file not found: {path}")
    samples: List[Sample] = []
    with path.open("r", encoding="utf-8-sig", newline="") as fh:
        reader = csv.reader(fh)
        try:
            header = next(reader)
        except StopIteration:
            raise ValueError(f"JTL is empty: {path}")
        header = [h.strip() for h in header]
        if "timeStamp" not in header or "elapsed" not in header or "label" not in header:
            raise ValueError(
                "not a field-named JMeter CSV JTL (expected header with "
                "timeStamp,elapsed,label,...); load bench.properties via -q so "
                "jmeter.save.saveservice.print_field_names=true is active"
            )
        index = {name: i for i, name in enumerate(header)}
        required = ["timeStamp", "elapsed", "label", "responseCode", "success"]
        missing = [c for c in required if c not in index]
        if missing:
            raise ValueError("JTL is missing required columns: " + ", ".join(missing))
        has_thread = "threadName" in index

        def cell(row: List[str], name: str) -> str:
            i = index.get(name)
            if i is None or i >= len(row):
                return ""
            return row[i]

        for lineno, row in enumerate(reader, start=2):
            if not row or all(not c.strip() for c in row):
                continue
            try:
                ts = float(cell(row, "timeStamp"))
                elapsed = float(cell(row, "elapsed"))
            except ValueError:
                raise ValueError(f"line {lineno}: non-numeric timeStamp/elapsed in JTL")
            code = cell(row, "responseCode").strip()
            failure = cell(row, "failureMessage")
            raw_success = cell(row, "success").strip().lower()
            if raw_success == "true":
                success = True
            elif raw_success == "false":
                success = False
            else:
                # Fallback for hand-written/minimal JTLs without a usable success column.
                success = not failure.strip() and code[:1] in ("2", "3")
            all_threads: Optional[int] = None
            raw_threads = cell(row, "allThreads").strip()
            if raw_threads:
                try:
                    all_threads = int(float(raw_threads))
                except ValueError:
                    all_threads = None
            samples.append(
                Sample(
                    ts_ms=ts,
                    elapsed_ms=elapsed,
                    label=cell(row, "label").strip(),
                    code=code,
                    message=cell(row, "responseMessage").strip(),
                    thread=cell(row, "threadName").strip() if has_thread else "",
                    success=success,
                    failure=failure,
                    all_threads=all_threads,
                )
            )
    if not samples:
        raise ValueError("JTL contains no samples")
    return samples


def one_line(text: str, limit: int = 400) -> str:
    flat = " ".join(str(text).replace("\r", " ").replace("\n", " ").split())
    return flat if len(flat) <= limit else flat[: limit - 3] + "..."


def format_codes(codes: Dict[str, int]) -> str:
    return ",".join(f"{code}:{n}" for code, n in sorted(codes.items()))


def run(args: argparse.Namespace) -> int:
    path = Path(args.jtl)
    try:
        samples = parse_jtl(path)
    except ValueError as exc:
        print(f"analyze: error: {exc}", file=sys.stderr)
        return 2

    if args.min_samples > 0 and len(samples) < args.min_samples:
        print(
            f"analyze: error: only {len(samples)} sample(s); need at least {args.min_samples}",
            file=sys.stderr,
        )
        return 2

    start_ms = min(s.ts_ms for s in samples)
    end_ms = max(s.ts_ms + s.elapsed_ms for s in samples)
    window_s = max((end_ms - start_ms) / 1000.0, 0.001)

    by_label: "OrderedDict[str, List[Sample]]" = OrderedDict()
    for s in sorted(samples, key=lambda x: x.label):
        by_label.setdefault(s.label, []).append(s)

    overall = summarize(samples, window_s)
    label_stats: List[Tuple[str, Stats]] = [
        (label, summarize(rows, window_s)) for label, rows in by_label.items()
    ]

    label_p95_max = (
        args.label_p95_max_ms if args.label_p95_max_ms is not None else args.p95_max_ms
    )
    print("=== app-cloud bench analysis ===")
    print(f"JTL: {path}")
    print(f"Scenario: {args.scenario or '(not specified)'}")
    print(
        f"Window: {window_s:.2f}s | Samples: {overall.n} | "
        f"Errors: {overall.errors} ({overall.error_rate * 100:.2f}%) | "
        f"Throughput: {overall.throughput:.2f} req/s"
    )
    print(f"Status codes: {format_codes(overall.codes)}")
    threads_seen = [s.all_threads for s in samples if s.all_threads is not None]
    if threads_seen:
        print(f"Active threads (allThreads): max={max(threads_seen)}")
    print()

    # ── per-label table ─────────────────────────────────────────────
    headers = ["Label", "Samples", "Errors", "Err%", "Thr/s", "p50", "p95", "p99", "max", "codes"]
    label_w = max([len("Label")] + [len(label) for label, _ in label_stats])
    rows: List[List[str]] = []
    for label, st in label_stats:
        rows.append(
            [
                label,
                str(st.n),
                str(st.errors),
                f"{st.error_rate * 100:.2f}",
                f"{st.throughput:.2f}",
                f"{st.p50:.0f}",
                f"{st.p95:.0f}",
                f"{st.p99:.0f}",
                f"{st.max_ms:.0f}",
                format_codes(st.codes),
            ]
        )
    widths = [
        max(len(headers[i]), max((len(r[i]) for r in rows), default=0))
        for i in range(len(headers))
    ]

    def fmt_row(values: List[str]) -> str:
        parts = [values[0].ljust(widths[0])]
        for i in range(1, len(values)):
            parts.append(values[i].rjust(widths[i]))
        return "  ".join(parts)

    print("Per label (latency in ms; nearest-rank p50/p95/p99):")
    print("  " + fmt_row(headers))
    for r in rows:
        print("  " + fmt_row(r))
    print()

    # ── failed samples (if any) ─────────────────────────────────────
    failed = [s for s in samples if not s.success]
    if failed:
        print(f"Failed samples (showing up to {args.max_failures} of {len(failed)}):")
        for s in failed[: args.max_failures]:
            detail = one_line(s.failure) if s.failure.strip() else one_line(s.message)
            print(
                f"  [{s.label}] thread={s.thread} code={s.code} "
                f"msg={one_line(s.message, 80)} :: {detail}"
            )
        if len(failed) > args.max_failures:
            print(f"  ... {len(failed) - args.max_failures} more in the JTL")
        print()

    # ── upload-init cap accounting ──────────────────────────────────
    upload_samples = [s for s in samples if s.label.startswith(UPLOAD_LABEL_PREFIX)]
    upload_codes = Counter(s.code for s in upload_samples)
    accepted = upload_codes.get(UPLOAD_OK, 0)
    rejected = upload_codes.get(UPLOAD_REJECTED, 0)
    other_upload = sum(
        n for code, n in upload_codes.items() if code not in (UPLOAD_OK, UPLOAD_REJECTED)
    )
    upload_threads: List[str] = [s.thread for s in upload_samples if s.thread]
    distinct_upload_threads = (
        len(set(upload_threads)) if upload_threads else len(upload_samples)
    )
    if upload_samples or args.upload_cap > 0:
        print(f'Upload-init cap accounting (labels starting with "{UPLOAD_LABEL_PREFIX}"):')
        line = (
            f"  samples={len(upload_samples)} accepted(200)={accepted} "
            f"rejected(429)={rejected} other={other_upload} "
            f"distinctThreads={distinct_upload_threads}"
        )
        if args.upload_cap > 0:
            required_rejected = max(0, distinct_upload_threads - args.upload_cap)
            line += (
                f" cap={args.upload_cap} requiredRejected>={required_rejected}"
            )
        print(line)
        print()

    # ── timeline buckets ────────────────────────────────────────────
    if args.bucket_seconds > 0:
        bucket_ms = args.bucket_seconds * 1000.0
        buckets: Dict[int, List[Sample]] = {}
        for s in samples:
            idx = int((s.ts_ms - start_ms) // bucket_ms)
            buckets.setdefault(idx, []).append(s)
        print(
            f"Timeline ({args.bucket_seconds:g}s buckets; latency in ms; "
            "threads=avg/max allThreads):"
        )
        print(
            "  Window".ljust(18)
            + "Threads".rjust(12)
            + "Samples".rjust(9)
            + "Thr/s".rjust(8)
            + "Errors".rjust(8)
            + "p50".rjust(7)
            + "p95".rjust(7)
            + "p99".rjust(7)
        )
        run_end_s = window_s
        for idx in sorted(buckets):
            rows_b = buckets[idx]
            t0 = idx * args.bucket_seconds
            t1 = min((idx + 1) * args.bucket_seconds, run_end_s)
            span = max(t1 - t0, 0.001)
            st = summarize(rows_b, span)
            th = [s.all_threads for s in rows_b if s.all_threads is not None]
            if th:
                th_text = f"{sum(th) / len(th):.0f}/{max(th)}"
            else:
                th_text = "-"
            window_text = f"t+{t0:.0f}-{t1:.0f}s"
            print(
                "  "
                + window_text.ljust(16)
                + th_text.rjust(12)
                + str(st.n).rjust(9)
                + f"{st.throughput:.2f}".rjust(8)
                + str(st.errors).rjust(8)
                + f"{st.p50:.0f}".rjust(7)
                + f"{st.p95:.0f}".rjust(7)
                + f"{st.p99:.0f}".rjust(7)
            )
        print()

    # ── SLO / threshold checks ──────────────────────────────────────
    checks: List[Tuple[str, bool, str]] = []
    err_pct = args.error_rate_max * 100.0
    checks.append(
        (
            "overall error rate",
            overall.error_rate <= args.error_rate_max + 1e-12,
            f"{overall.error_rate * 100:.2f}% <= {err_pct:.2f}% ({overall.errors}/{overall.n})",
        )
    )
    for label, st in label_stats:
        checks.append(
            (
                f"error rate [{label}]",
                st.error_rate <= args.error_rate_max + 1e-12,
                f"{st.error_rate * 100:.2f}% <= {err_pct:.2f}% ({st.errors}/{st.n})",
            )
        )
    checks.append(
        (
            "overall p95",
            overall.p95 <= args.p95_max_ms,
            f"{overall.p95:.0f}ms <= {args.p95_max_ms:g}ms",
        )
    )
    for label, st in label_stats:
        checks.append(
            (
                f"p95 [{label}]",
                st.p95 <= label_p95_max,
                f"{st.p95:.0f}ms <= {label_p95_max:g}ms",
            )
        )
    if args.p99_max_ms > 0:
        checks.append(
            (
                "overall p99",
                overall.p99 <= args.p99_max_ms,
                f"{overall.p99:.0f}ms <= {args.p99_max_ms:g}ms",
            )
        )
    if args.upload_cap > 0:
        if not upload_samples:
            checks.append(
                (
                    "upload-init cap",
                    False,
                    f"no upload-init samples found (label prefix '{UPLOAD_LABEL_PREFIX}')",
                )
            )
        else:
            checks.append(
                (
                    f"upload-init accepted(200) <= cap({args.upload_cap})",
                    accepted <= args.upload_cap,
                    f"{accepted} <= {args.upload_cap}",
                )
            )
            required_rejected = max(0, distinct_upload_threads - args.upload_cap)
            checks.append(
                (
                    "upload-init rejected(429) >= racing threads - cap",
                    rejected >= required_rejected,
                    f"{rejected} >= {required_rejected} (threads={distinct_upload_threads}, cap={args.upload_cap})",
                )
            )
            checks.append(
                (
                    "upload-init status is only 200/429",
                    other_upload == 0,
                    f"other={other_upload}"
                    + (f" ({format_codes(upload_codes)})" if upload_codes else ""),
                )
            )

    print(
        "SLO checks "
        f"(errorRateMax={err_pct:.2f}%, p95MaxMs={args.p95_max_ms:g}, "
        f"labelP95MaxMs={label_p95_max:g}, "
        f"p99MaxMs={'off' if args.p99_max_ms <= 0 else f'{args.p99_max_ms:g}'}, "
        f"uploadCap={'off' if args.upload_cap <= 0 else args.upload_cap}):"
    )
    failed_checks = 0
    for name, ok, detail in checks:
        mark = "PASS" if ok else "FAIL"
        if not ok:
            failed_checks += 1
        print(f"  [{mark}] {name}: {detail}")
    print()

    if failed_checks:
        print(f"RESULT: FAIL ({failed_checks} check(s) failed)")
        return 1
    print(f"RESULT: PASS ({len(checks)} check(s) passed)")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="Analyze an app-cloud bench JMeter CSV JTL and enforce SLOs."
    )
    p.add_argument("--jtl", required=True, help="path to results.jtl (CSV with field names)")
    p.add_argument("--scenario", default="", help="label for the report (load|stress|concurrency)")
    p.add_argument(
        "--error-rate-max",
        type=float,
        default=0.01,
        help="max error fraction overall and per label (default 0.01 = 1%%)",
    )
    p.add_argument(
        "--p95-max-ms", type=float, default=2000.0, help="overall p95 gate in ms (default 2000)"
    )
    p.add_argument(
        "--label-p95-max-ms",
        type=float,
        default=None,
        help="per-label p95 gate in ms (default: same as --p95-max-ms)",
    )
    p.add_argument(
        "--p99-max-ms",
        type=float,
        default=0.0,
        help="overall p99 gate in ms; 0 disables (default 0)",
    )
    p.add_argument(
        "--upload-cap",
        type=int,
        default=0,
        help="enforce upload-init accepted(200) <= cap and rejected(429) >= threads-cap; 0 disables",
    )
    p.add_argument(
        "--bucket-seconds",
        type=float,
        default=15.0,
        help="timeline bucket width in seconds; 0 disables the timeline (default 15)",
    )
    p.add_argument(
        "--max-failures", type=int, default=10, help="failed samples to print (default 10)"
    )
    p.add_argument(
        "--min-samples", type=int, default=1, help="error out below this many samples (default 1)"
    )
    return p


def main(argv: Optional[List[str]] = None) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
    except Exception:
        pass
    parser = build_parser()
    args = parser.parse_args(argv)
    if not (0.0 <= args.error_rate_max <= 1.0):
        print("analyze: error: --error-rate-max must be within [0, 1]", file=sys.stderr)
        return 2
    if args.p95_max_ms <= 0:
        print("analyze: error: --p95-max-ms must be positive", file=sys.stderr)
        return 2
    if args.label_p95_max_ms is not None and args.label_p95_max_ms <= 0:
        print("analyze: error: --label-p95-max-ms must be positive", file=sys.stderr)
        return 2
    if args.p99_max_ms < 0 or args.upload_cap < 0 or args.bucket_seconds < 0:
        print("analyze: error: thresholds/bucket/upload-cap must be non-negative", file=sys.stderr)
        return 2
    return run(args)


if __name__ == "__main__":
    sys.exit(main())
