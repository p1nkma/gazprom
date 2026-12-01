import re
from uuid import UUID

from .archive_context import SCADA_SCOPE, ScreenRecord
from .contracts import AuditReport, Contract, RasterRegion, Version
from .errors import ApiError
from .workspace_commands import WorkspaceCommands, ensure_project_version
from .workspace_contracts import AuditInput, Chat, GenerationInput, IntentRef, Ref, Text
from .workspace_graph import EditorGraph, GraphEditing
from .workspace_store import append_message, encode, get_intent, idempotent, require


class AssistantInput(Contract):
    text: Text
    version_id: UUID | None = None
    report_id: UUID | None = None
    intent_ref: IntentRef | None = None
    ocr_region: RasterRegion | None = None
    draft_graph: EditorGraph | None = None
    synthetic: bool = False


class AssistantAccepted(Contract):
    kind: str
    message_id: UUID
    job_id: UUID | None = None


EXPLAIN = re.compile(r"\b(объясни\w*|почему|расскажи\w*|основани\w*|что означа\w*)\b")
REFERENCE = re.compile(r"\b(scada|hmi|isa|nema|нотаци\w*|норм\w*|стандарт\w*|правил\w*|пропорц\w*)\b", re.IGNORECASE)
SCREEN = re.compile(r"\b(что за экран|какой экран|что это за|откуда этот экран|что на экране)\b", re.IGNORECASE)
OCR_QUESTION = re.compile(r"\b(тег\w*|подпис\w*|распозн\w*|ocr|что на экране)\b", re.IGNORECASE)
AUDIT = re.compile(r"\b(провер\w*|аудит\w*|свер\w*|найди\w*|оцени\w*)\b")
AUDIT_ACTION = re.compile(
    r"\b(проверь\w*|проверить|проведи\w*\s+(?:проверк\w*|аудит\w*)|запусти\w*\s+(?:проверк\w*|аудит\w*)|аудируй\w*|сверь\w*|сверить|найди\w*|оцени\w*)\b"
)
FIX = re.compile(r"\b(исправ\w*|предлож\w*|поправ\w*)\b")
GENERATE = re.compile(r"\b(создай\w*|сгенер\w*|построй\w*|нарисуй\w*|собери\w*)\b")
EQUIPMENT = re.compile(r"\b(колонн\w*|емкост\w*|насос\w*|датчик\w*|фильтр\w*)\b")
MANUAL = re.compile(r"\b(перемест\w*|добав\w*|удал\w*|замен\w*|переимен\w*|соедин\w*)\b")


def _format_source(item) -> str:
    source = item.source_ref
    location = f", стр. {source.page}" if source.page is not None else ""
    if source.clause:
        location += f", п. {source.clause}"
    return f" Источник: {source.document}{location}."


def explain_report(report: AuditReport, query: str) -> str:
    coverage = report.coverage
    lines = [f"В сохранённом отчёте нарушений: {coverage.violation}, требуют проверки: {coverage.unknown}."]
    if report.verdict == "incomplete":
        lines.append("Отчёт частичный, соответствие всему стандарту не установлено.")
    violations = [item for item in report.findings if item.status == "violation"]
    for item in violations[:3]:
        lines.append(f"{item.explanation}{_format_source(item)}")
    if not violations:
        unknowns = [
            item for item in report.findings
            if item.status == "unknown" and item.rule_id not in {"demo.raster.ocr_text", "demo.raster.ocr_region"}
        ]
        for item in unknowns[:3]:
            lines.append(f"{item.explanation}{_format_source(item)}")
        if any(item.rule_id == "demo.raster.ocr_limit" for item in unknowns):
            lines.append("Чтобы проверить участок листа, выделите область на схеме и повторите проверку.")
        for item in report.findings:
            if item.status == "pass" and item.rule_id == "demo.column.min_ratio":
                lines.append(f"{item.explanation}{_format_source(item)}")
                break
    if OCR_QUESTION.search(query):
        words = dict.fromkeys(
            item.actual["text"] for item in report.findings
            if item.rule_id == "demo.raster.ocr_text" and isinstance(item.actual.get("text"), str)
        )
        if words:
            lines.append("Примеры OCR из сохранённого отчёта: " + ", ".join(list(words)[:6]) + ".")
    return "\n".join(lines)


def request_kind(text: str, has_version: bool) -> str:
    normalized = text.casefold().replace("ё", "е")
    if GENERATE.search(normalized):
        return "generate"
    if AUDIT_ACTION.search(normalized):
        return "audit"
    if EXPLAIN.search(normalized):
        return "reply"
    if AUDIT.search(normalized) or FIX.search(normalized):
        return "audit"
    if SCREEN.search(normalized):
        return "reply"
    if not has_version and EQUIPMENT.search(normalized) and not MANUAL.search(normalized):
        return "generate"
    return "reply"


def command(
    commands: WorkspaceCommands,
    chat_id: UUID,
    body: AssistantInput,
    key: str,
    archive: dict[str, ScreenRecord],
    graph: GraphEditing | None = None,
) -> AssistantAccepted:
    kind = request_kind(body.text, body.version_id is not None)
    if kind == "audit" and body.version_id is not None:
        audit_version_id = body.version_id
        if body.draft_graph is not None:
            if commands.cloud_mode and not body.synthetic:
                raise ApiError(
                    400,
                    "synthetic_required",
                    "Подтвердите синтетическое происхождение пояснения",
                )
            if graph is None:
                raise ApiError(500, "snapshot_unavailable", "Сервис снимков редактора недоступен")
            with commands.store.connect() as db:
                chat = require(db, "chats", chat_id, Chat)
                if body.intent_ref:
                    get_intent(db, body.intent_ref, chat.project_id)
            snapshot = graph.snapshot_for_version(
                body.version_id,
                body.draft_graph,
                f"{key}:snapshot",
                project_id=chat.project_id,
            )
            audit_version_id = snapshot.id
        accepted = commands.start_audit(chat_id, AuditInput(
            version_id=audit_version_id, context=body.text, intent_ref=body.intent_ref,
            ocr_region=body.ocr_region, synthetic=body.synthetic,
        ), key, assistant_fingerprint=encode(body))
    elif kind == "generate":
        accepted = commands.start_generation(chat_id, GenerationInput(text=body.text, synthetic=body.synthetic), key, assistant_fingerprint=encode(body))
    else:
        return reply(commands, chat_id, body, key, kind, archive)
    return AssistantAccepted(kind=kind, message_id=accepted.message_id, job_id=accepted.job_id)


def reply(commands: WorkspaceCommands, chat_id: UUID, body: AssistantInput, key: str, kind: str, archive: dict[str, ScreenRecord]) -> AssistantAccepted:
    with commands.store.write() as (db, _):
        chat = require(db, "chats", chat_id, Chat)

        def append() -> AssistantAccepted:
            refs: list[Ref] = []
            screen = None
            if body.version_id is not None:
                version = ensure_project_version(db, body.version_id, chat.project_id)
                refs.append(Ref(kind="version", id=version.id))
                screen = archive.get(version.source_artifact.sha256)
            report = None
            if body.report_id is not None:
                report = require(db, "reports", body.report_id, AuditReport)
                if body.version_id != report.version_id:
                    report_version = require(db, "versions", report.version_id, Version)
                    if not (report_version.origin == "snapshot" and report_version.parent_id == body.version_id):
                        raise ApiError(409, "report_version_mismatch", "Отчёт относится к другой версии листа")
                    if all(ref.kind != "version" or ref.id != report.version_id for ref in refs):
                        refs.append(Ref(kind="version", id=report.version_id))

            text = "Опишите оборудование для новой схемы или попросите проверить открытый лист."
            if kind == "audit":
                text = "Откройте или загрузите лист, затем попросите проверить его."
            elif MANUAL.search(body.text.casefold().replace("ё", "е")) and not EXPLAIN.search(body.text.casefold()):
                text = "Укажите лист и попросите предложить исправления по аудиту. Для ручного изменения геометрии используйте инструменты редактируемого листа."
            elif report is not None:
                refs.append(Ref(kind="report", id=report.id))
                text = explain_report(report, body.text)
            elif body.version_id is not None:
                text = "Для объяснения по этому листу сначала запустите проверку, например «Проверь схему»."

            if screen is not None:
                text = f"{screen.description()}\n\n{text}"
            if REFERENCE.search(body.text):
                text = f"{text}\n\n{SCADA_SCOPE}"
            submitted = append_message(db, chat, "user", body.text, [ref for ref in refs if ref.kind == "version"])
            append_message(db, chat, "assistant", text, refs)
            return AssistantAccepted(kind="reply", message_id=submitted.id)

        return idempotent(db, f"{chat.project_id}:commands:{chat_id}", key, encode(body), AssistantAccepted, append)
