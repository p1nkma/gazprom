from collections import Counter
from decimal import Decimal

from .contracts import (
    AuditMode,
    AuditReport,
    Coverage,
    Evidence,
    Finding,
    Intent,
    IntentFlow,
    Scene,
    SourceRef,
    Status,
    Version,
)
from .profile import CATALOG, DEMO_SOURCE, MIN_COLUMN_RATIO, RULESET_VERSION

IMPORTED_SVG_INTENT_RULESET_VERSION = f"{RULESET_VERSION}-imported-svg-1"


def make_finding(
    rule: str,
    status: Status,
    targets: list[str],
    evidence: list[Evidence],
    actual: dict,
    expected: dict,
    explanation: str,
    source: SourceRef = DEMO_SOURCE,
) -> Finding:
    is_violation = status == "violation"
    return Finding(
        id=f"{rule}:{':'.join(targets) or 'fragment'}",
        rule_id=rule,
        status=status,
        severity="major" if is_violation else None,
        severity_source="team_demo" if is_violation else None,
        target_ids=targets,
        evidence=evidence,
        actual=actual,
        expected=expected,
        source_ref=source,
        explanation=explanation,
    )


def build_report(
    version: Version,
    scene: Scene,
    intent: Intent | None,
    ratio_source: SourceRef,
    *,
    mode: AuditMode | None = None,
    match_imported_tags: bool = False,
) -> AuditReport:
    columns = [node for node in scene.nodes if node.body_bounds is not None]
    unknown_location = Evidence(
        artifact_id=version.source_artifact.id,
        svg_element_id=None,
        bbox=None,
        reason="На исходном SVG не установлено положение элемента",
    )
    findings = []
    for column in columns:
        width, height = column.body_size or column.body_bounds[2:]
        ratio = Decimal(str(height)) / Decimal(str(width))
        valid = ratio >= Decimal(str(MIN_COLUMN_RATIO))
        formatted_ratio = f"{ratio:.6f}".rstrip("0").rstrip(".").replace(".", ",")
        findings.append(
            make_finding(
                "demo.column.min_ratio",
                "pass" if valid else "violation",
                [column.id],
                column.evidence[:1],
                {"width": width, "height": height, "ratio": float(ratio)},
                {"min_ratio": MIN_COLUMN_RATIO},
                f"Отношение высоты корпуса к ширине: {formatted_ratio}. Минимум: 3,0.",
                ratio_source,
            )
        )
    if not columns:
        applicable = intent is None or any(
            obj.kind == "column" for obj in intent.objects
        )
        findings.append(
            make_finding(
                "demo.column.min_ratio",
                "unknown" if applicable else "not_applicable",
                [],
                [unknown_location] if applicable else [],
                {"ratio": None},
                {"min_ratio": MIN_COLUMN_RATIO},
                "В SVG не найден полностью видимый корпус с учебной разметкой."
                if applicable
                else "В задании нет колонн, в SVG они не обнаружены.",
                ratio_source,
            )
        )

    if intent is not None:
        findings.extend(
            check_intent(scene, intent, unknown_location, match_imported_tags=match_imported_tags)
        )
    if scene.scope.frame_complete:
        findings.extend(check_frame(scene, unknown_location))
    ruleset_version = (
        IMPORTED_SVG_INTENT_RULESET_VERSION
        if intent is not None and match_imported_tags else RULESET_VERSION
    )
    return finish_report(version, intent, findings, mode=mode, ruleset_version=ruleset_version)


def finish_report(
    version: Version,
    intent: Intent | None,
    findings: list[Finding],
    *,
    mode: AuditMode | None = None,
    ruleset_version: str = RULESET_VERSION,
) -> AuditReport:
    if version.report_id is None:
        raise ValueError("Для отчёта требуется ID")
    counts = Counter(finding.status for finding in findings)
    verdict = "pass"
    if counts["violation"]:
        verdict = "violations"
    elif counts["unknown"] or not counts["pass"]:
        verdict = "incomplete"
    return AuditReport(
        id=version.report_id,
        version_id=version.id,
        intent_id=intent.id if intent else None,
        intent_revision=intent.revision if intent else None,
        catalog_version=version.catalog_version,
        ruleset_version=ruleset_version,
        mode=mode or ("first_export" if version.origin == "generated" else "upload"),
        source_sha256=version.source_artifact.sha256,
        coverage=Coverage.model_validate(dict(counts)),
        verdict=verdict,
        findings=findings,
        created_at=version.created_at,
    )


def check_frame(scene: Scene, unknown_location: Evidence) -> list[Finding]:
    navigation = scene.navigation_main
    findings = [
        make_finding(
            "demo.frame.navigation_main",
            "pass" if navigation else "violation",
            [],
            [navigation or unknown_location],
            {"label": "Основная часть" if navigation else None},
            {"label": "Основная часть"},
            "Размеченная подпись зоны «Основная часть» находится в пределах кадра."
            if navigation
            else "В полном учебном кадре отсутствует видимая размеченная подпись зоны «Основная часть».",
        )
    ]
    tags = Counter(node.tag_raw for node in scene.nodes if node.tag_raw is not None)
    for node in scene.nodes:
        expected_fill = CATALOG[node.kind].fill.lower()
        fill = node.fill
        if fill and fill.startswith("#") and len(fill) == 4:
            fill = "#" + "".join(letter * 2 for letter in fill[1:])
        findings.append(
            make_finding(
                "demo.style.fill",
                "pass" if fill == expected_fill else "violation",
                [node.id],
                node.evidence[:1],
                {"fill": fill},
                {"fill": expected_fill},
                "Заливка УГО совпадает с учебным шаблоном."
                if fill == expected_fill
                else "Заливка УГО отличается от учебного шаблона.",
            )
        )
        if node.tag_raw is not None:
            font_ok = node.label_font_family == "sans-serif"
            unique = tags[node.tag_raw] == 1
            findings.append(
                make_finding(
                    "demo.style.label_font",
                    "pass" if font_ok else "violation",
                    [node.id],
                    node.evidence[1:] or node.evidence[:1],
                    {"font_family": node.label_font_family},
                    {"font_family": "sans-serif"},
                    "Семейство шрифта совпадает с учебным шаблоном."
                    if font_ok
                    else "Семейство шрифта отличается от учебного шаблона или не задано.",
                )
            )
            findings.append(
                make_finding(
                    "demo.tag.unique",
                    "pass" if unique else "violation",
                    [node.id],
                    node.evidence,
                    {"tag": node.tag_raw, "count": tags[node.tag_raw]},
                    {"count": 1},
                    "Тег встречается один раз в учебном кадре."
                    if unique
                    else "Тег повторяется в учебном кадре.",
                )
            )
    return findings


def check_intent(
    scene: Scene, intent: Intent, unknown_location: Evidence, *, match_imported_tags: bool = False
) -> list[Finding]:
    findings = []
    observed = {node.id: node for node in scene.nodes}
    tag_counts = Counter()
    unique_tags = {}
    if match_imported_tags:
        tag_counts.update(node.tag_raw for node in scene.nodes if node.tag_raw is not None)
        unique_tags = {node.tag_raw: node for node in scene.nodes if tag_counts[node.tag_raw] == 1}
    resolved_ids: dict[str, str] = {}
    for obj in intent.objects:
        node = observed.get(obj.id) or unique_tags.get(obj.tag)
        if node is not None:
            resolved_ids[obj.id] = node.id
        object_ok = node is not None and node.kind == obj.kind
        location = node.evidence[:1] if node else [unknown_location]
        findings.append(
            make_finding(
                "demo.intent.object_present",
                "pass" if object_ok else "violation",
                [obj.id],
                location,
                {"kind": node.kind if node else None},
                {"kind": obj.kind},
                f"Объект {obj.tag} найден."
                if object_ok
                else f"Объект {obj.tag} отсутствует или имеет другой тип.",
            )
        )
        tag = node.tag_raw if node else None
        tag_ok = tag == obj.tag
        if tag_ok:
            explanation = f"Тег {tag} прочитан из SVG."
        elif tag:
            explanation = f"Ожидался тег {obj.tag}, в SVG прочитан {tag}."
        elif tag_counts[obj.tag] > 1:
            explanation = f"Тег {obj.tag} повторяется, поэтому объект задания нельзя сопоставить однозначно."
        else:
            explanation = f"Ожидаемый тег {obj.tag} отсутствует в SVG."
        findings.append(
            make_finding(
                "demo.intent.tag_present",
                "pass" if tag_ok else "violation",
                [obj.id],
                node.evidence if node else location,
                {"tag": tag},
                {"tag": obj.tag},
                explanation,
            )
        )

    for link in intent.links:
        flow = isinstance(link, IntentFlow)
        kind = "process_flow" if flow else "instrument_attachment"
        source_id, target_id = (
            (link.from_id, link.to_id) if flow else (link.column_id, link.instrument_id)
        )
        expected_source = resolved_ids.get(source_id, source_id)
        expected_target = resolved_ids.get(target_id, target_id)
        matched = next(
            (
                edge
                for edge in scene.edges
                if edge.kind == kind
                and (not flow or edge.direction == "forward")
                and edge.source
                and edge.to
                and (edge.source.node_id, edge.to.node_id) == (expected_source, expected_target)
            ),
            None,
        )
        candidate = matched or next(
            (edge for edge in scene.edges if edge.id == link.id), None
        )
        source_key, target_key = (
            ("from_id", "to_id") if flow else ("column_id", "instrument_id")
        )
        observed_source = (
            candidate.source.node_id if candidate and candidate.source else None
        )
        observed_target = candidate.to.node_id if candidate and candidate.to else None
        actual = {
            "attached": matched is not None,
            source_key: observed_source,
            target_key: observed_target,
        }
        expected = {"attached": True, source_key: expected_source, target_key: expected_target}
        if flow:
            actual["direction"] = candidate.direction if candidate else None
            expected["direction"] = "forward"
        findings.append(
            make_finding(
                "demo.intent.process_flow" if flow else "demo.intent.attachment",
                "pass" if matched else "violation",
                [source_id, target_id],
                candidate.evidence if candidate else [unknown_location],
                actual,
                expected,
                "Линия соединяет рассчитанные порты ожидаемой пары."
                if matched
                else "В SVG отсутствует линия, соединяющая порты ожидаемой пары.",
            )
        )
    return findings
