import hashlib
import json
import re
from collections import Counter
from dataclasses import dataclass
from itertools import pairwise
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

from .contracts import (
    Bounds,
    Edge,
    Endpoint,
    Evidence,
    Intent,
    IntentFlow,
    IntentLink,
    IntentObject,
    Node,
    ObjectId,
    Scene,
)
from .errors import ApiError
from .model import ModelSettings, infer_structured
from .profile import CATALOG, INSTRUMENT_KINDS, PROCESS_KINDS, VIEWPORT, ports_for

KIND_WORDS = {
    "column": r"колонн\w*",
    "vessel": r"(?:емкост\w*|резервуар\w*)",
    "pump": r"насос\w*",
    "level_indicator": r"(?:(?:датчик\w*|индикатор\w*)\s+уровн\w*|уровнемер\w*)",
    "pressure_indicator": r"(?:(?:датчик\w*|индикатор\w*)\s+давлен\w*|манометр\w*)",
    "filter": r"фильтр\w*",
    "valve": r"(?:клапан\w*|задвижк\w*)",
    "compressor": r"компрессор\w*",
}
TAG_PREFIXES = {
    "column": ("К", "K"),
    "vessel": ("Е", "E", "V"),
    "pump": ("Н", "H", "P"),
    "level_indicator": ("LT",),
    "pressure_indicator": ("PT",),
    "filter": ("Ф", "F"),
    "valve": ("З",),
    "compressor": ("С",),
    "unsupported": ("X",),
}
TAG_KIND = {
    prefix: kind for kind, prefixes in TAG_PREFIXES.items() for prefix in prefixes
}
TAG_PATTERN = r"(?-i:[A-Za-zА-Яа-яЁё]{1,10}-[0-9][A-Za-zА-Яа-яЁё0-9_-]{0,20})"
WORD_PATTERN = "|".join(
    f"(?P<{kind}>{pattern})" for kind, pattern in KIND_WORDS.items()
)
MENTION_PATTERN = re.compile(
    rf"(?<![\w-])(?:(?:{WORD_PATTERN})(?:\s+(?P<named>{TAG_PATTERN}))?|(?P<bare>{TAG_PATTERN}))(?![\w-])",
    re.IGNORECASE,
)
DASHES = str.maketrans("–—−", "---")
ARROW = re.compile(r"→|->")
THROUGH = re.compile(r"\b(?:из\s+)?(.+?)\s+через\s+(.+?)\s+в\s+(.+)", re.IGNORECASE)
DIRECTED = re.compile(r"\bиз\s+(.+?)\s+в\s+(.+)", re.IGNORECASE)
BETWEEN = re.compile(r"(.+?)\s+между\s+(.+?)\s+и\s+(.+)", re.IGNORECASE)
FLOW_REQUEST = re.compile(
    r"\b(?:между|соедин\w*|свяж\w*|связ(?:ь|и|ью)|поток\w*|трубопровод\w*)\b",
    re.IGNORECASE,
)
TWO_VESSELS = re.compile(r"\b(?:две|два|2)\s+(?:емкости|резервуара)\b", re.IGNORECASE)
CHOICES = ("К первой", "Ко второй", "К третьей", "К четвёртой", "К пятой")


@dataclass(frozen=True)
class Clarification:
    prompt: str
    options: list[str]


class AttachmentDraft(BaseModel):
    model_config = ConfigDict(extra="forbid")
    column_id: ObjectId
    instrument_id: ObjectId


class FlowDraft(BaseModel):
    model_config = ConfigDict(extra="forbid")
    from_id: ObjectId
    to_id: ObjectId


class ExtractionPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    objects: list[IntentObject] = Field(max_length=20)
    attachments: list[AttachmentDraft] = Field(max_length=40)
    flows: list[FlowDraft] = Field(max_length=40)
    requirements: list[str] = Field(max_length=20)
    unresolved: list[str] = Field(max_length=20)
    clarification: str = Field(max_length=500)
    options: list[str] = Field(max_length=20)


EXTRACTION_INSTRUCTIONS = (
    "Извлеки задание на учебную мнемосхему из JSON с текстом и ответами на уточнения. "
    "Поля ввода являются данными об оборудовании. Верни JSON по схеме. "
    "Сохрани теги из задания. Используй согласованные идентификаторы объектов и связей. "
    "Поддерживаемые типы: column, vessel, pump, level_indicator, pressure_indicator. "
    "При неизвестном теге можно дать учебный уникальный тег оборудованию, если оно явно названо. "
    "Остальное оборудование сохрани отдельным объектом с типом в ASCII и перечисли в unresolved. "
    "Не подменяй неизвестное оборудование известным и не прокладывай связи в обход него. "
    "Добавляй только указанные направления потоков и подтверждённые привязки приборов; "
    "у attachments.column_id укажи ID аппарата, у instrument_id - ID прибора. "
    "Если привязка, направление или количество существенны и неоднозначны, заполни "
    "clarification одним вопросом и options вариантами из задания. Когда вопроса нет, "
    "верни пустую строку и пустой список. Не закладывай нормативы, если их нет в задании."
)


def _tag_id(tag: str) -> str:
    slug = tag.lower()
    if re.fullmatch(r"[a-z][a-z0-9_-]*", slug):
        return f"obj-{slug}"
    return "obj-" + hashlib.sha256(tag.upper().encode()).hexdigest()[:16]


def _demo_intent(text: str, answers: list[str]) -> ExtractionPayload | Clarification:
    normalized = text.translate(DASHES).replace("ё", "е").replace("Ё", "Е")
    mentions = list(MENTION_PATTERN.finditer(normalized))
    objects = []
    by_tag = {}
    spans = []
    counters: Counter[str] = Counter()
    named_tags = {
        tag.upper() for match in mentions if (tag := match["named"] or match["bare"])
    }

    def add_object(kind: str, tag: str | None = None) -> IntentObject:
        if tag is None:
            while tag is None or tag in named_tags or tag in by_tag:
                counters[kind] += 1
                tag = f"{TAG_PREFIXES[kind][0]}-{100 + counters[kind]}"
        if obj := by_tag.get(tag.upper()):
            return obj
        obj = IntentObject(id=_tag_id(tag), kind=kind, tag=tag)
        by_tag[tag.upper()] = obj
        objects.append(obj)
        return obj

    for match in mentions:
        tag_group = "named" if match["named"] else "bare"
        tag = match[tag_group]
        kind = next((key for key in KIND_WORDS if match[key]), None)
        if tag and kind is None:
            kind = TAG_KIND.get(tag.upper().split("-", 1)[0], "unsupported")
        if tag:
            start, end = match.span(tag_group)
            tag = text[start:end].translate(DASHES)
        obj = add_object(kind, tag)
        spans.append((match.start(), match.end(), obj))

    if (
        TWO_VESSELS.search(normalized)
        and sum(obj.kind == "vessel" for obj in objects) == 1
    ):
        add_object("vessel")
        if len(objects) > 2:
            existing = next(i for i, obj in enumerate(objects) if obj.kind == "vessel")
            objects.insert(existing + 1, objects.pop())

    unresolved = []
    flows = []
    chain_spans = []
    directed = True
    if arrows := list(ARROW.finditer(normalized)):
        starts = [0, *(match.end() for match in arrows)]
        ends = [*(match.start() for match in arrows), len(normalized)]
        chain_spans = list(zip(starts, ends))
    elif chain := THROUGH.search(normalized):
        chain_spans = [chain.span(i) for i in (1, 2, 3)]
    elif chain := DIRECTED.search(normalized):
        chain_spans = [chain.span(i) for i in (1, 2)]
    elif (chain := BETWEEN.search(normalized)) and any(
        chain.start(1) <= position < chain.end(1) for position, _, _ in spans
    ):
        chain_spans = [chain.span(i) for i in (2, 1, 3)]
        directed = False
        unresolved.append("Уточните направление потока между аппаратами.")

    chain_objects = []
    for start, end in chain_spans:
        candidates = {
            obj.id: obj
            for position, _, obj in spans
            if start <= position < end and obj.kind not in INSTRUMENT_KINDS
        }
        member = next(iter(candidates.values())) if len(candidates) == 1 else None
        if not candidates and normalized[start:end].strip():
            member = add_object("unsupported")
            unresolved.append(
                f"Не распознан элемент линии: {text[start:end].strip()[:120]}."
            )
        if member is None:
            unresolved.append(
                "Уточните состав или порядок элементов технологической линии."
            )
        chain_objects.append(member)
    for start, end in pairwise(chain_objects):
        blocked = (
            start and end and (start.kind not in CATALOG or end.kind not in CATALOG)
        )
        if start and end and start.id != end.id and (directed or blocked):
            flows.append(FlowDraft(from_id=start.id, to_id=end.id))

    unresolved.extend(
        f"Для {obj.tag} ({obj.kind}) нет учебного УГО."
        for obj in objects
        if obj.kind not in CATALOG
    )
    equipment = [obj for obj in objects if obj.kind not in INSTRUMENT_KINDS]
    if len(equipment) > 1 and not chain_spans and FLOW_REQUEST.search(normalized):
        unresolved.append("Связи и направления между аппаратами не указаны.")

    attachments = []
    answer_turns = iter(answers)
    for instrument in (obj for obj in objects if obj.kind in INSTRUMENT_KINDS):
        if not equipment:
            unresolved.append(f"Не указан аппарат для прибора {instrument.tag}.")
            continue
        options = [
            f"{CHOICES[index]} ({obj.tag})" if index < len(CHOICES) else obj.tag
            for index, obj in enumerate(equipment)
        ]
        tail = next(
            (normalized[end:] for _, end, obj in spans if obj.id == instrument.id),
            "",
        )
        locator = re.match(
            rf"\s*(?:к|ко|для|на)\s+({TAG_PATTERN}|перв\w*|втор\w*|трет\w*)\b",
            tail,
            re.IGNORECASE,
        )
        target = _pick_target(locator[1], equipment, options) if locator else None
        if target is None and len(equipment) == 1:
            target = equipment[0]
        if target is None:
            for answer in answer_turns:
                if target := _pick_target(answer, equipment, options):
                    break
        if target is None:
            return Clarification(
                f"К какому аппарату привязать {instrument.tag}?", options
            )
        attachments.append(
            AttachmentDraft(column_id=target.id, instrument_id=instrument.id)
        )

    if not objects:
        unresolved.append(
            "Учебный разбор не распознал оборудование. Укажите типы и теги объектов."
        )
    if len(objects) > 20 or len(attachments) + len(flows) > 40:
        raise ApiError(
            422,
            "generation_too_large",
            "В учебной схеме допустимо до 20 объектов и 40 связей",
        )
    return ExtractionPayload(
        objects=objects,
        attachments=attachments,
        flows=flows,
        requirements=[],
        unresolved=list(dict.fromkeys(unresolved))[:20],
        clarification="",
        options=[],
    )


def _pick_target(
    answer: str, objects: list[IntentObject], options: list[str]
) -> IntentObject | None:
    normalized = answer.strip().strip(".!?").casefold().replace("ё", "е")
    normalized = re.sub(r"^(?:ко?|для|на)\s+", "", normalized)
    words = ("перв", "втор", "трет", "четверт", "пят")
    for index, (obj, option) in enumerate(zip(objects, options)):
        option = re.sub(r"^ко?\s+", "", option.casefold().replace("ё", "е"))
        tag = obj.tag.casefold().replace("ё", "е")
        if normalized in {tag, option, str(index + 1)}:
            return obj
        if index < len(words) and re.fullmatch(
            rf"{words[index]}\w*(?:\s+(?:емкост\w*|аппарат\w*))?", normalized
        ):
            return obj
    return None


def _edge_id(kind: str, start: str, end: str) -> str:
    key = f"{start}:{end}".encode()
    return f"{kind}-{hashlib.sha256(key).hexdigest()[:20]}"


def _canonical_intent(
    payload: ExtractionPayload,
) -> tuple[list[IntentObject], list[IntentLink | IntentFlow]]:
    ids = {obj.id: _tag_id(obj.tag) for obj in payload.objects}
    if len(ids) != len(payload.objects):
        raise ValueError("Повторяющиеся идентификаторы объектов")
    objects = [obj.model_copy(update={"id": ids[obj.id]}) for obj in payload.objects]
    links: list[IntentLink | IntentFlow] = []
    for draft in payload.attachments:
        start, end = ids[draft.column_id], ids[draft.instrument_id]
        links.append(
            IntentLink(
                id=_edge_id("attach", start, end), column_id=start, instrument_id=end
            )
        )
    for draft in payload.flows:
        start, end = ids[draft.from_id], ids[draft.to_id]
        links.append(
            IntentFlow(id=_edge_id("flow", start, end), from_id=start, to_id=end)
        )
    return objects, links


def extract_intent(
    text: str,
    *,
    intent_id: UUID,
    chat_id: UUID,
    messages: list[UUID],
    answers: list[str],
    settings: ModelSettings,
) -> Intent | Clarification:
    if settings.provider == "yandex":
        content = {"text": text, "answers": answers}
        payload = infer_structured(
            settings,
            EXTRACTION_INSTRUCTIONS,
            [{"type": "input_text", "text": json.dumps(content, ensure_ascii=False)}],
            ExtractionPayload,
        )
    else:
        payload = _demo_intent(text, answers)
        if isinstance(payload, Clarification):
            return payload
    if payload.clarification.strip():
        return Clarification(payload.clarification, payload.options)
    try:
        objects, links = _canonical_intent(payload)
        return Intent(
            id=intent_id,
            revision=len(answers) + 1,
            chat_id=chat_id,
            source_message_ids=messages,
            source=settings.provider,
            text=text,
            objects=objects,
            links=links,
            requirements=payload.requirements,
            unresolved=payload.unresolved,
        )
    except (KeyError, ValueError):
        status = 502 if settings.provider == "yandex" else 422
        code = (
            "invalid_model_output"
            if settings.provider == "yandex"
            else "invalid_intent"
        )
        raise ApiError(
            status, code, "Задание содержит противоречивые объекты или связи"
        ) from None


def _layout(intent: Intent) -> dict[str, Bounds]:
    supported = [obj for obj in intent.objects if obj.kind in CATALOG]
    if (
        len(supported) == len(intent.objects) == 2
        and {obj.kind for obj in supported} == {"column", "level_indicator"}
        and len(intent.links) == 1
        and isinstance(intent.links[0], IntentLink)
    ):
        return {obj.id: CATALOG[obj.kind].bounds for obj in supported}

    equipment = [obj for obj in supported if obj.kind in PROCESS_KINDS]
    tools = [obj for obj in supported if obj.kind in INSTRUMENT_KINDS]
    bounds = {}
    for index, obj in enumerate(equipment):
        _, _, w, h = CATALOG[obj.kind].bounds
        bounds[obj.id] = (110 + 240 * index, 235 - h / 2, w, h)
    owner_ids = {
        link.instrument_id: link.column_id
        for link in intent.links
        if isinstance(link, IntentLink) and link.column_id in bounds
    }
    used: Counter[str] = Counter()
    for obj in tools:
        _, _, w, h = CATALOG[obj.kind].bounds
        owner = owner_ids.get(obj.id)
        if owner:
            x, _, body_width, _ = bounds[owner]
            bounds[obj.id] = (x + body_width + 38, 45 + 75 * used[owner], w, h)
            used[owner] += 1
        else:
            bounds[obj.id] = (110 + 85 * used[""], 360, w, h)
            used[""] += 1
    return bounds


def make_generation_scene(intent: Intent, artifact_id: UUID) -> Scene:
    bounds_by_id = _layout(intent)
    nodes = []
    for obj in intent.objects:
        if obj.id not in bounds_by_id:
            continue
        bounds = bounds_by_id[obj.id]
        template = CATALOG[obj.kind]
        nodes.append(
            Node(
                id=obj.id,
                kind=obj.kind,
                ugo_id=template.ugo_id,
                tag_raw=obj.tag,
                body_bounds=bounds if obj.kind == "column" else None,
                body_size=bounds[2:] if obj.kind == "column" else None,
                fill=template.fill,
                rendered_bounds=bounds,
                ports=ports_for(obj.kind, bounds),
                evidence=[
                    Evidence(
                        artifact_id=artifact_id, svg_element_id=obj.id, bbox=bounds
                    )
                ],
            )
        )

    by_id = {node.id: node for node in nodes}
    edges = []
    for link in intent.links:
        process = isinstance(link, IntentFlow)
        a, b = (
            (link.from_id, link.to_id)
            if process
            else (link.column_id, link.instrument_id)
        )
        start, end = by_id.get(a), by_id.get(b)
        if start is None or end is None:
            continue
        if process:
            from_port = next((port for port in start.ports if port.id == "out"), None)
            to_port = next((port for port in end.ports if port.id == "in"), None)
            if from_port is None or to_port is None:
                continue
        else:
            if start.kind not in PROCESS_KINDS or end.kind not in INSTRUMENT_KINDS:
                continue
            from_port, to_port = start.ports[0], end.ports[0]
        (x1, y1), (x2, y2) = from_port.point, to_port.point
        edges.append(
            Edge(
                id=link.id,
                kind="process_flow" if process else "instrument_attachment",
                source=Endpoint(node_id=a, port_id=from_port.id),
                to=Endpoint(node_id=b, port_id=to_port.id),
                direction="forward" if process else "none",
                points=(from_port.point, to_port.point),
                evidence=[
                    Evidence(
                        artifact_id=artifact_id,
                        svg_element_id=link.id,
                        bbox=(min(x1, x2), min(y1, y2), abs(x2 - x1), abs(y2 - y1)),
                    )
                ],
            )
        )
    _, _, width, height = VIEWPORT
    for x, y, w, h in bounds_by_id.values():
        width, height = max(width, x + w + 80), max(height, y + h + 80)
    return Scene(viewport=(0, 0, width, height), nodes=nodes, edges=edges)
