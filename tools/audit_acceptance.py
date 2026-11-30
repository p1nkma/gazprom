"""Build and verify the synthetic SVG dataset for the demo-1 audit profile."""

import argparse
import json
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter
from xml.etree.ElementTree import Element, SubElement, tostring

from backend.profile import slide_source
from backend.store import Store, digest

FindingKey = tuple[str, tuple[str, ...]]
EXPECTED: dict[str, frozenset[FindingKey]] = {
    "none": frozenset(),
    "ratio": frozenset({("demo.column.min_ratio", ("column",))}),
    "fill": frozenset({("demo.style.fill", ("column",))}),
    "font": frozenset({("demo.style.label_font", ("column",))}),
    "navigation": frozenset({("demo.frame.navigation_main", ())}),
    "duplicate-tag": frozenset({
        ("demo.tag.unique", ("column",)), ("demo.tag.unique", ("vessel",)),
    }),
}
FAMILIES = (
    ("row", 70, 50, 230, 0, "ratio", "fill"),
    ("staggered", 145, 72, 285, 100, "font", "navigation"),
    ("right", 480, 45, 120, 65, "duplicate-tag", "ratio"),
    ("lower", 270, 142, 455, -10, "fill", "font"),
    ("opposed", 410, 95, 82, 90, "navigation", "duplicate-tag"),
    ("wide", 65, 130, 500, -15, "ratio", "fill"),
)


@dataclass(frozen=True)
class Sample:
    name: str
    family: str
    split: str
    fault: str
    svg: bytes

    @property
    def expected(self) -> frozenset[FindingKey]:
        return EXPECTED[self.fault]


def svg_frame(cx: int, cy: int, vx: int, dy: int, fault: str, pair: int) -> bytes:
    frame = Element("svg", {
        "xmlns": "http://www.w3.org/2000/svg",
        "viewBox": "0 0 760 420",
        "data-frame-complete": "true",
    })
    height = 100 if fault == "ratio" else 120 + 8 * pair
    SubElement(frame, "rect", {
        "id": "column", "data-role": "column-body", "x": str(cx), "y": str(cy),
        "width": "40", "height": str(height),
        "fill": "#ff0000" if fault == "fill" else "#dedee2",
    })
    vessel_y = cy + dy + pair * 14
    SubElement(frame, "rect", {
        "id": "vessel", "data-role": "vessel-body", "x": str(vx), "y": str(vessel_y),
        "width": "100", "height": "80", "fill": "#e3eaf0",
    })
    tag = f"K-{100 + pair}"
    SubElement(frame, "text", {
        "id": "column-label", "data-for": "column", "x": str(cx + 20),
        "y": str(cy + 145), "font-family": "serif" if fault == "font" else "sans-serif",
    }).text = tag
    SubElement(frame, "text", {
        "id": "vessel-label", "data-for": "vessel", "x": str(vx + 50),
        "y": str(vessel_y + 96), "font-family": "sans-serif",
    }).text = tag if fault == "duplicate-tag" else f"V-{100 + pair}"
    if fault != "navigation":
        SubElement(frame, "text", {
            "id": "main", "data-role": "navigation-main", "x": "25", "y": "360",
        }).text = "Основная часть"
    return tostring(frame, encoding="utf-8")


def samples() -> list[Sample]:
    result = []
    for index, (family, cx, cy, vx, dy, first, second) in enumerate(FAMILIES):
        split = "development" if index < 4 else "holdout"
        for pair, fault in enumerate((first, second), start=1):
            for applied in ("none", fault):
                name = f"{family}-{pair}-{applied}"
                result.append(Sample(
                    name, family, split, applied,
                    svg_frame(cx, cy, vx, dy, applied, pair),
                ))
    return result


def labels(items: Iterable[FindingKey]) -> list[dict]:
    return [{"rule_id": rule, "target_ids": list(targets)} for rule, targets in sorted(items)]


def evaluate() -> dict:
    recorded = []
    counts = {
        split: {
            "samples": 0,
            "expected": 0,
            "found": 0,
            "missed": 0,
            "false_positives": 0,
            "failed": 0,
        }
        for split in ("development", "holdout")
    }
    with TemporaryDirectory() as directory:
        store = Store(Path(directory))
        for sample in samples():
            started = perf_counter()
            result = store.persist(
                "upload", None, sample.svg, slide_source(False), None, digest(sample.svg)
            )
            report = result.report
            expected = Counter(sample.expected)
            actual = Counter(
                (finding.rule_id, tuple(sorted(finding.target_ids)))
                for finding in report.findings if finding.status == "violation"
            )
            missed = expected - actual
            false_positives = actual - expected
            expected_verdict = "violations" if sample.expected else "pass"
            ok = not missed and not false_positives and report.verdict == expected_verdict
            totals = counts[sample.split]
            totals["samples"] += 1
            totals["expected"] += expected.total()
            totals["found"] += (actual & expected).total()
            totals["missed"] += missed.total()
            totals["false_positives"] += false_positives.total()
            totals["failed"] += not ok
            recorded.append({
                "file": f"{sample.name}.svg", "family": sample.family, "split": sample.split,
                "fault": sample.fault, "expected": labels(sample.expected),
                "actual": labels(actual.elements()), "verdict": report.verdict, "ok": ok,
                "elapsed_ms": round((perf_counter() - started) * 1000, 2),
            })
    return {"profile": "demo-1", "splits": counts, "cases": recorded}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, help="Create a new directory for SVGs and results.")
    args = parser.parse_args()
    report = evaluate()
    serialized = json.dumps(report, ensure_ascii=True, indent=2)
    if args.output_dir is not None:
        args.output_dir.mkdir(parents=True, exist_ok=False)
        for sample in samples():
            (args.output_dir / f"{sample.name}.svg").write_bytes(sample.svg)
        (args.output_dir / "audit-results.json").write_text(serialized + "\n", encoding="utf-8")
    print(serialized)
    return int(any(split["failed"] for split in report["splits"].values()))


if __name__ == "__main__":
    raise SystemExit(main())
