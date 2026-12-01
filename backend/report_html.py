import json
from html import escape
from urllib.parse import urlsplit

from .contracts import AuditReport, Evidence, Finding, SourceRef

STATUS_LABELS = {
    "pass": "Пройдено",
    "violation": "Нарушение",
    "unknown": "Недостаточно данных",
    "not_applicable": "Неприменимо",
}
VERDICT_LABELS = {
    "pass": "Проверка пройдена",
    "violations": "Обнаружены нарушения",
    "incomplete": "Проверка неполная",
}


def json_text(value: object) -> str:
    return escape(json.dumps(value, ensure_ascii=False, sort_keys=True))


def safe_href(href: str | None) -> str | None:
    if (
        not href
        or "\\" in href
        or any(char.isspace() or ord(char) < 32 for char in href)
    ):
        return None
    try:
        parsed = urlsplit(href)
    except ValueError:
        return None
    if href.startswith("/") and not href.startswith("//") and not parsed.netloc:
        return href
    if (
        parsed.scheme == "https"
        and parsed.hostname
        and not parsed.username
        and not parsed.password
    ):
        return href
    return None


def render_source(source: SourceRef) -> str:
    title = escape(source.document)
    if href := safe_href(source.href):
        title = f'<a href="{escape(href, quote=True)}" target="_blank" rel="noopener noreferrer">{title}</a>'
    if source.page is not None:
        title += f", стр. {source.page}"
    if source.clause:
        title += f", п. {escape(source.clause)}"
    return title


def render_evidence(evidence: Evidence) -> str:
    bbox = json_text(evidence.bbox) if evidence.bbox is not None else "Рамка неизвестна"
    identifier = (
        f"<dt>Элемент SVG</dt><dd>{escape(evidence.svg_element_id)}</dd>"
        if evidence.svg_element_id
        else ""
    )
    reason = (
        f"<dt>Основание</dt><dd>{escape(evidence.reason)}</dd>"
        if evidence.reason
        else ""
    )
    confidence = (
        f"<dt>Уверенность</dt><dd>{evidence.confidence:.1%}</dd>"
        if evidence.confidence is not None
        else ""
    )
    return (
        f"<li><dl><dt>Артефакт</dt><dd><code>{evidence.artifact_id}</code></dd>"
        f"<dt>Координаты</dt><dd><code>{escape(evidence.coordinate_space)} {bbox}</code></dd>"
        f"{identifier}{reason}{confidence}</dl></li>"
    )


def render_finding(finding: Finding) -> str:
    evidence = "".join(map(render_evidence, finding.evidence))
    evidence_section = f"<h3>Свидетельства</h3><ul>{evidence}</ul>" if evidence else ""
    severity = (
        "<dt>Критичность</dt><dd>Существенное нарушение (оценка команды)</dd>"
        if finding.severity
        else ""
    )
    return (
        f'<article id="{escape(finding.id, quote=True)}" data-status="{escape(finding.status)}">'
        f"<h2>{STATUS_LABELS[finding.status]} <code>{escape(finding.rule_id)}</code></h2>"
        f"<p>{escape(finding.explanation)}</p>"
        f"<dl><dt>Объекты</dt><dd><code>{json_text(finding.target_ids)}</code></dd>"
        f"<dt>Факт</dt><dd><code>{json_text(finding.actual)}</code></dd>"
        f"<dt>Ожидание</dt><dd><code>{json_text(finding.expected)}</code></dd>"
        f"{severity}<dt>Источник</dt><dd>{render_source(finding.source_ref)}</dd></dl>"
        f"{evidence_section}</article>"
    )


def render_report(report: AuditReport) -> str:
    coverage = report.coverage.model_dump(by_alias=True)
    totals = "".join(
        f"<li>{label} <strong>{coverage[status]}</strong></li>"
        for status, label in STATUS_LABELS.items()
    )
    findings = "".join(map(render_finding, report.findings))
    intent = (
        f"<dt>Задание</dt><dd><code>{report.intent_id}</code>, редакция {report.intent_revision}</dd>"
        if report.intent_id
        else "<dt>Охват</dt><dd>Применимые правила профиля</dd>"
    )
    verdict = (
        "Правила профиля пройдены"
        if report.verdict == "pass" and report.intent_id is None
        else VERDICT_LABELS[report.verdict]
    )
    return f"""<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Отчёт об аудите мнемосхемы</title>
<style>
body {{ color: #2f2c27; background: #f9f6f2; font: 1rem/1.55 system-ui, sans-serif; margin: 0; }}
main {{ max-width: 56rem; margin: auto; padding: clamp(1rem, 4vw, 3rem); }}
h1, h2, h3 {{ line-height: 1.25; }} h2 {{ font-size: 1.25rem; }} h3 {{ font-size: 1rem; }}
article {{ border: 1px solid #ddd7cc; padding: 1rem; margin: 1rem 0; }}
article[data-status="violation"] h3 {{ color: #9c292d; }}
article ul {{ padding-left: 1.5rem; }} dl {{ margin: 0; }} dt {{ font-weight: 650; }}
dd {{ margin: 0 0 .45rem; overflow-wrap: anywhere; }} code {{ font-size: .9em; overflow-wrap: anywhere; }}
.coverage {{ display: flex; gap: .5rem 1.25rem; flex-wrap: wrap; list-style: none; padding: 0; }}
a {{ color: #5e664d; }} a:focus-visible {{ outline: 2px solid currentColor; outline-offset: .15rem; }}
</style>
</head>
<body><main>
<h1>Отчёт об аудите мнемосхемы</h1>
<p><strong>{verdict}</strong></p>
<ul class="coverage" aria-label="Покрытие проверок">{totals}</ul>
<dl><dt>Отчёт</dt><dd><code>{report.id}</code></dd>
<dt>Версия схемы</dt><dd><code>{report.version_id}</code></dd>{intent}
<dt>Профиль, каталог и правила</dt><dd><code>{escape(report.profile_id)} · {escape(report.catalog_version)} · {escape(report.ruleset_version)}</code></dd>
<dt>Режим</dt><dd><code>{escape(report.mode)}</code></dd>
<dt>SHA-256 файла</dt><dd><code>{escape(report.source_sha256)}</code></dd>
<dt>Время отчёта</dt><dd><time datetime="{report.created_at.isoformat()}">{report.created_at.isoformat()}</time></dd></dl>
{findings}
</main></body>
</html>"""
