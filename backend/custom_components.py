import math
import re
from datetime import UTC, datetime
from typing import Annotated, Literal
from uuid import uuid4
from xml.etree import ElementTree as ET

from defusedxml import ElementTree as SafeET
from defusedxml.common import DefusedXmlException
from pydantic import BaseModel, ConfigDict, StringConstraints, model_validator

from .contracts import Bounds, Contract, Kind, ObjectId, Point
from .errors import ApiError
from .profile import CATALOG, ports_for
from .svg import NUMBER, SEPARATOR, SVG_NS, parse_transform
from .workspace_contracts import Name
from .workspace_store import WorkspaceStore, encode, idempotent, list_records, now

BUILTIN_TIMESTAMP = datetime(2026, 1, 1, tzinfo=UTC)
MAX_IMPORT_BYTES = 256 * 1024
MAX_IMPORT_ELEMENTS = 400
MAX_IMPORT_DEPTH = 24
SAFE_COLOR = re.compile(
    r"^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|none|currentColor|[A-Za-z]{2,24}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\))$",
    re.IGNORECASE,
)
SAFE_HEX_COLOR = re.compile(r"^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})|none)$")
SAFE_PATH_DATA = re.compile(r"^[0-9A-Za-z.,+\-\s]+$")
SAFE_POINTS = re.compile(r"^[0-9eE.,+\-\s]+$")
SAFE_DASHARRAY = re.compile(r"^[0-9.,\s]+$")
SAFE_OPACITY = re.compile(r"^(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+)$")
SAFE_WIDTH_ATTR = re.compile(r"^\s*([0-9]*\.?[0-9]+)\s*(?:px)?\s*$", re.IGNORECASE)
XML_HEADER = re.compile(r"^<\?xml\s[^?]*\?>")

SAFE_GRAPHIC_TAGS = {"path", "rect", "circle", "line", "polyline", "polygon", "ellipse"}
DROP_SUBTREE_TAGS = {
    "script",
    "foreignObject",
    "style",
    "defs",
    "use",
    "image",
    "a",
    "title",
    "desc",
    "metadata",
    "text",
    "tspan",
    "clipPath",
    "mask",
    "filter",
    "linearGradient",
    "radialGradient",
    "pattern",
    "symbol",
    "marker",
    "animate",
    "animateTransform",
    "animateMotion",
    "set",
}
PRESENTATION_ATTRS = {
    "fill",
    "fill-opacity",
    "fill-rule",
    "stroke",
    "stroke-width",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-dasharray",
    "stroke-opacity",
    "opacity",
}
TAG_GEOMETRY_ATTRS: dict[str, tuple[str, ...]] = {
    "path": ("d",),
    "rect": ("x", "y", "width", "height", "rx", "ry"),
    "circle": ("cx", "cy", "r"),
    "ellipse": ("cx", "cy", "rx", "ry"),
    "line": ("x1", "y1", "x2", "y2"),
    "polyline": ("points",),
    "polygon": ("points",),
}
REQUIRED_GEOMETRY_ATTRS: dict[str, tuple[str, ...]] = {
    "path": ("d",),
    "rect": ("width", "height"),
    "circle": ("r",),
    "ellipse": ("rx", "ry"),
    "line": ("x1", "y1", "x2", "y2"),
    "polyline": ("points",),
    "polygon": ("points",),
}

PortName = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)
]
ShortLabel = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)
]
VersionTag = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=32)
]
DescriptionText = Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)]


class ComponentPort(BaseModel):
    """Точка подключения (порт) компонента УГО в локальных координатах [0..bounds[2], 0..bounds[3]]."""

    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    id: ObjectId
    name: PortName
    point: Point
    direction: Literal["in", "out", "control", "neutral"] = "neutral"
    kind: Literal["process", "instrument"] = "process"


class ComponentDefinition(Contract):
    """Определение УГО-компонента (корпоративного, библиотечного или пользовательского)."""

    id: str
    ugo_id: str
    name: Name
    type_label: ShortLabel
    category: ShortLabel
    description: DescriptionText = ""
    version: VersionTag = "1.0"
    author: ShortLabel = "Пользователь"
    origin: Literal["corporate", "library", "user"]
    readonly: bool
    derived_from_id: str | None = None
    base_kind: Kind
    element: Literal["rect", "circle", "custom"]
    bounds: Bounds
    fill: str
    svg_markup: str | None = None
    ports: list[ComponentPort]
    rules_note: DescriptionText = ""
    created_at: datetime
    updated_at: datetime

    @model_validator(mode="after")
    def validate_component(self) -> "ComponentDefinition":
        _, _, width, height = self.bounds
        if width <= 0 or height <= 0:
            raise ValueError("Размеры компонента должны быть положительными")
        if not SAFE_HEX_COLOR.fullmatch(self.fill):
            raise ValueError("Заливка должна быть HEX-цветом или none")
        seen_ports: set[str] = set()
        for port in self.ports:
            if port.id in seen_ports:
                raise ValueError(f"Повторяющийся идентификатор порта {port.id}")
            seen_ports.add(port.id)
            px, py = port.point
            if not (-1e-6 <= px <= width + 1e-6 and -1e-6 <= py <= height + 1e-6):
                raise ValueError(
                    f"Порт {port.id} выходит за границы компонента [0..{width}, 0..{height}]"
                )
        return self


class ComponentCreate(Contract):
    """Запрос на создание пользовательского компонента или импорт SVG."""

    name: Name
    type_label: ShortLabel = "Пользовательский элемент"
    category: ShortLabel = "Аппараты"
    description: DescriptionText = ""
    version: VersionTag = "1.0"
    author: ShortLabel = "Пользователь"
    base_kind: Kind = "vessel"
    element: Literal["rect", "circle", "custom"] = "custom"
    bounds: Bounds = (0.0, 0.0, 96.0, 80.0)
    fill: str = "#e3eaf0"
    svg_markup: str | None = None
    svg_import: str | None = None
    ports: list[ComponentPort] | None = None
    rules_note: DescriptionText = ""
    ugo_id: ShortLabel | None = None


class ComponentUpdate(Contract):
    """Запрос на изменение пользовательского компонента."""

    name: Name | None = None
    type_label: ShortLabel | None = None
    category: ShortLabel | None = None
    description: DescriptionText | None = None
    version: VersionTag | None = None
    author: ShortLabel | None = None
    base_kind: Kind | None = None
    element: Literal["rect", "circle", "custom"] | None = None
    bounds: Bounds | None = None
    fill: str | None = None
    svg_markup: str | None = None
    svg_import: str | None = None
    ports: list[ComponentPort] | None = None
    rules_note: DescriptionText | None = None


class ComponentCloneInput(Contract):
    """Необязательные параметры при клонировании компонента."""

    name: Name | None = None
    author: ShortLabel | None = None


class ComponentDeleteResult(Contract):
    """Результат удаления пользовательского компонента."""

    deleted: bool = True
    id: str


def _local_name(tag: str) -> str:
    if "}" in tag:
        return tag.rsplit("}", 1)[1]
    return tag


def _format_num(value: float) -> str:
    if abs(value) < 1e-9:
        return "0"
    if float(value).is_integer():
        return str(int(value))
    return f"{value:.4f}".rstrip("0").rstrip(".")


def _parse_dimension(raw: str | None) -> float | None:
    if raw is None:
        return None
    match = SAFE_WIDTH_ATTR.match(raw)
    if not match:
        return None
    val = float(match.group(1))
    return val if math.isfinite(val) and val > 0 else None


def _parse_svg_root(raw_svg: str, *, allow_fragment: bool) -> tuple[ET.Element, Bounds | None]:
    data = raw_svg.strip()
    if not data:
        raise ApiError(400, "invalid_svg", "Пустое содержимое SVG")
    if len(data.encode("utf-8")) > MAX_IMPORT_BYTES:
        raise ApiError(413, "file_too_large", "Импортируемый SVG должен занимать не более 256 КиБ")
    declaration = XML_HEADER.match(data)
    body = data[declaration.end() :] if declaration else data
    if "<?" in body:
        raise ApiError(400, "invalid_svg", "Инструкции обработки XML не допускаются")

    try:
        root = SafeET.fromstring(
            data, forbid_dtd=True, forbid_entities=True, forbid_external=True
        )
    except (DefusedXmlException, ET.ParseError, UnicodeError) as exc:
        if allow_fragment and not data.lstrip().startswith("<svg"):
            wrapped = f'<svg xmlns="{SVG_NS}" viewBox="0 0 96 80">{body}</svg>'
            try:
                root = SafeET.fromstring(
                    wrapped, forbid_dtd=True, forbid_entities=True, forbid_external=True
                )
            except (DefusedXmlException, ET.ParseError, UnicodeError) as inner_exc:
                raise ApiError(400, "invalid_svg", "Некорректная разметка SVG") from inner_exc
        else:
            raise ApiError(400, "invalid_svg", "Некорректный XML/SVG документ") from exc

    local = _local_name(root.tag)
    if local == "g" and allow_fragment:
        wrapper = ET.Element(f"{{{SVG_NS}}}svg", {"viewBox": "0 0 96 80"})
        wrapper.append(root)
        return wrapper, (0.0, 0.0, 96.0, 80.0)
    if local != "svg":
        raise ApiError(400, "invalid_svg", "Корневым элементом должен быть <svg>")

    viewbox: Bounds | None = None
    if "viewBox" in root.attrib:
        parts = SEPARATOR.split(root.attrib["viewBox"].strip())
        if len(parts) == 4 and all(NUMBER.fullmatch(part) for part in parts):
            vx, vy, vw, vh = (float(p) for p in parts)
            if all(math.isfinite(v) for v in (vx, vy, vw, vh)) and vw > 0 and vh > 0:
                viewbox = (vx, vy, vw, vh)
    if viewbox is None:
        w = _parse_dimension(root.attrib.get("width"))
        h = _parse_dimension(root.attrib.get("height"))
        if w is not None and h is not None:
            viewbox = (0.0, 0.0, w, h)
    return root, viewbox


def _sanitize_presentation_attr(key: str, value: str) -> str | None:
    cleaned = value.strip()
    lower = cleaned.lower()
    if any(token in lower for token in ("url(", "javascript:", "expression(")):
        return None
    if key in {"fill", "stroke"}:
        return cleaned if SAFE_COLOR.fullmatch(cleaned) else None
    if key in {"fill-opacity", "stroke-opacity", "opacity"}:
        return cleaned if SAFE_OPACITY.fullmatch(cleaned) else None
    if key == "fill-rule":
        return cleaned if cleaned in {"nonzero", "evenodd"} else None
    if key == "stroke-linecap":
        return cleaned if cleaned in {"butt", "round", "square"} else None
    if key == "stroke-linejoin":
        return cleaned if cleaned in {"miter", "round", "bevel"} else None
    if key == "stroke-dasharray":
        return cleaned if (cleaned == "none" or SAFE_DASHARRAY.fullmatch(cleaned)) else None
    if key == "stroke-width":
        if NUMBER.fullmatch(cleaned) and float(cleaned) >= 0:
            return cleaned
        return None
    return None


def _sanitize_attrs(tag: str, attrib: dict[str, str]) -> dict[str, str] | None:
    cleaned: dict[str, str] = {}
    for raw_key, raw_val in attrib.items():
        if "}" in raw_key:
            continue
        key = raw_key
        if key.startswith("on") or key in {"href", "src", "style", "class", "id"}:
            continue
        if key == "transform":
            try:
                parse_transform(raw_val)
            except ApiError:
                continue
            cleaned["transform"] = raw_val.strip()
            continue
        if key in PRESENTATION_ATTRS:
            val = _sanitize_presentation_attr(key, raw_val)
            if val is not None:
                cleaned[key] = val
            continue
        if tag in TAG_GEOMETRY_ATTRS and key in TAG_GEOMETRY_ATTRS[tag]:
            val = raw_val.strip()
            if key == "d":
                if SAFE_PATH_DATA.fullmatch(val):
                    cleaned[key] = val
            elif key == "points":
                if SAFE_POINTS.fullmatch(val):
                    cleaned[key] = val
            elif NUMBER.fullmatch(val) and math.isfinite(float(val)):
                cleaned[key] = val
    for required in REQUIRED_GEOMETRY_ATTRS.get(tag, ()):
        if required not in cleaned:
            return None
    return cleaned


def _estimate_element_bounds(tag: str, attrs: dict[str, str]) -> list[Point]:
    pts: list[Point] = []
    if tag == "rect":
        x = float(attrs.get("x", "0"))
        y = float(attrs.get("y", "0"))
        w = float(attrs["width"])
        h = float(attrs["height"])
        pts.extend([(x, y), (x + w, y + h)])
    elif tag == "circle":
        cx = float(attrs.get("cx", "0"))
        cy = float(attrs.get("cy", "0"))
        r = float(attrs["r"])
        pts.extend([(cx - r, cy - r), (cx + r, cy + r)])
    elif tag == "ellipse":
        cx = float(attrs.get("cx", "0"))
        cy = float(attrs.get("cy", "0"))
        rx = float(attrs["rx"])
        ry = float(attrs["ry"])
        pts.extend([(cx - rx, cy - ry), (cx + rx, cy + ry)])
    elif tag == "line":
        pts.extend(
            [
                (float(attrs["x1"]), float(attrs["y1"])),
                (float(attrs["x2"]), float(attrs["y2"])),
            ]
        )
    elif tag in {"polyline", "polygon"}:
        nums = [float(v) for v in SEPARATOR.split(attrs["points"].strip()) if v]
        for i in range(0, len(nums) - 1, 2):
            pts.append((nums[i], nums[i + 1]))
    elif tag == "path":
        nums = [float(m.group(0)) for m in NUMBER.finditer(attrs["d"])]
        for i in range(0, len(nums) - 1, 2):
            pts.append((nums[i], nums[i + 1]))
    return pts


def _collect_safe_tree(
    source_parent: ET.Element,
    target_parent: ET.Element,
    bbox_points: list[Point],
    *,
    depth: int,
    counter: list[int],
) -> int:
    if depth > MAX_IMPORT_DEPTH:
        return 0
    kept = 0
    for child in source_parent:
        if not isinstance(child.tag, str):
            continue
        counter[0] += 1
        if counter[0] > MAX_IMPORT_ELEMENTS:
            raise ApiError(400, "invalid_svg", "SVG содержит слишком много элементов")
        tag = _local_name(child.tag)
        if tag in DROP_SUBTREE_TAGS:
            continue
        if tag == "g":
            attrs = _sanitize_attrs("g", child.attrib) or {}
            group = ET.Element("g", attrs)
            sub_kept = _collect_safe_tree(
                child, group, bbox_points, depth=depth + 1, counter=counter
            )
            if sub_kept > 0:
                target_parent.append(group)
                kept += sub_kept
            continue
        if tag in SAFE_GRAPHIC_TAGS:
            attrs = _sanitize_attrs(tag, child.attrib)
            if attrs is None:
                continue
            ET.SubElement(target_parent, tag, attrs)
            bbox_points.extend(_estimate_element_bounds(tag, attrs))
            kept += 1
    return kept


def sanitize_svg_import(raw_svg: str, *, allow_fragment: bool = False) -> str:
    """Очищает SVG от опасных тегов/атрибутов и нормализует в область 0 0 96 80."""
    root, viewbox = _parse_svg_root(raw_svg, allow_fragment=allow_fragment)
    container = ET.Element("g")
    bbox_points: list[Point] = []
    kept = _collect_safe_tree(root, container, bbox_points, depth=1, counter=[0])
    if kept == 0:
        raise ApiError(
            400,
            "invalid_svg",
            "SVG не содержит поддерживаемых графических примитивов (path, rect, circle, line, polyline, polygon, ellipse)",
        )

    if viewbox is None:
        if bbox_points:
            xs = [p[0] for p in bbox_points]
            ys = [p[1] for p in bbox_points]
            vx, vy = min(xs), min(ys)
            vw = max(max(xs) - vx, 1.0)
            vh = max(max(ys) - vy, 1.0)
            viewbox = (vx, vy, vw, vh)
        else:
            viewbox = (0.0, 0.0, 96.0, 80.0)

    vx, vy, vw, vh = viewbox
    scale = min(96.0 / vw, 80.0 / vh)
    tx = (96.0 - vw * scale) / 2.0 - vx * scale
    ty = (80.0 - vh * scale) / 2.0 - vy * scale

    if (
        len(container) == 1
        and container[0].tag == "g"
        and abs(scale - 1.0) < 1e-6
        and abs(tx) < 1e-6
        and abs(ty) < 1e-6
    ):
        output = container[0]
    else:
        output = container
        if abs(scale - 1.0) >= 1e-6 or abs(tx) >= 1e-6 or abs(ty) >= 1e-6:
            output.set(
                "transform",
                f"translate({_format_num(tx)} {_format_num(ty)}) scale({_format_num(scale)})",
            )
    return ET.tostring(output, encoding="unicode")


def _default_ports(bounds: Bounds) -> list[ComponentPort]:
    _, _, w, h = bounds
    return [
        ComponentPort(
            id="in",
            name="Вход",
            point=(0.0, h / 2.0),
            direction="in",
            kind="process",
        ),
        ComponentPort(
            id="out",
            name="Выход",
            point=(w, h / 2.0),
            direction="out",
            kind="process",
        ),
    ]


def _corporate_ports(kind: Kind, bounds: Bounds) -> list[ComponentPort]:
    port_meta: dict[str, tuple[str, Literal["in", "out", "control", "neutral"], Literal["process", "instrument"]]] = {
        "in": ("Вход", "in", "process"),
        "out": ("Выход", "out", "process"),
        "level-tap": ("Отбор уровня", "control", "instrument"),
        "signal": ("Сигнал", "in", "instrument"),
        "attachment": (
            "Импульсная линия" if kind == "pressure_indicator" else "Присоединение КИП",
            "in" if kind == "pressure_indicator" else "control",
            "instrument",
        ),
    }
    return [
        ComponentPort(
            id=p.id,
            name=port_meta[p.id][0],
            point=p.point,
            direction=port_meta[p.id][1],
            kind=port_meta[p.id][2],
        )
        for p in ports_for(kind, bounds)
    ]


def _builtin_component(
    *,
    id: str,
    name: str,
    type_label: str,
    category: str,
    description: str,
    origin: Literal["corporate", "library"],
    base_kind: Kind,
    element: Literal["rect", "circle", "custom"],
    bounds: Bounds,
    fill: str,
    svg_markup: str,
    ports: list[ComponentPort],
    rules_note: str = "",
) -> ComponentDefinition:
    return ComponentDefinition(
        id=id,
        ugo_id=id,
        name=name,
        type_label=type_label,
        category=category,
        description=description,
        version="1.0",
        author="ОмГТУ · Кейс №8",
        origin=origin,
        readonly=True,
        derived_from_id=None,
        base_kind=base_kind,
        element=element,
        bounds=bounds,
        fill=fill,
        svg_markup=svg_markup,
        ports=ports,
        rules_note=rules_note,
        created_at=BUILTIN_TIMESTAMP,
        updated_at=BUILTIN_TIMESTAMP,
    )


def _build_builtin_components() -> tuple[ComponentDefinition, ...]:
    col_tpl = CATALOG["column"]
    ves_tpl = CATALOG["vessel"]
    pmp_tpl = CATALOG["pump"]
    li_tpl = CATALOG["level_indicator"]
    pi_tpl = CATALOG["pressure_indicator"]

    col_bounds: Bounds = (0.0, 0.0, col_tpl.bounds[2], col_tpl.bounds[3])
    ves_bounds: Bounds = (0.0, 0.0, ves_tpl.bounds[2], ves_tpl.bounds[3])
    pmp_bounds: Bounds = (0.0, 0.0, pmp_tpl.bounds[2], pmp_tpl.bounds[3])
    li_bounds: Bounds = (0.0, 0.0, li_tpl.bounds[2], li_tpl.bounds[3])
    pi_bounds: Bounds = (0.0, 0.0, pi_tpl.bounds[2], pi_tpl.bounds[3])

    corporate = [
        _builtin_component(
            id=col_tpl.ugo_id,
            name="Колонна",
            type_label="Ректификационная колонна",
            category="Аппараты",
            description="Вертикальный колонный аппарат учебного профиля demo-1 с проверкой соотношения сторон H/W ≥ 3.",
            origin="corporate",
            base_kind="column",
            element="rect",
            bounds=col_bounds,
            fill=col_tpl.fill,
            svg_markup=(
                '<g><rect x="33" y="6" width="30" height="68" rx="6" fill="#dedee2" stroke="#253046" stroke-width="2.2"/>'
                '<line x1="35" y1="24" x2="61" y2="24" stroke="#253046" stroke-width="1.4" stroke-dasharray="3 2"/>'
                '<line x1="35" y1="40" x2="61" y2="40" stroke="#253046" stroke-width="1.4" stroke-dasharray="3 2"/>'
                '<line x1="35" y1="56" x2="61" y2="56" stroke="#253046" stroke-width="1.4" stroke-dasharray="3 2"/></g>'
            ),
            ports=_corporate_ports("column", col_bounds),
            rules_note="Обязательное отношение высоты к ширине ≥ 3,0 (demo.column.min_ratio).",
        ),
        _builtin_component(
            id=ves_tpl.ugo_id,
            name="Ёмкость",
            type_label="Технологическая ёмкость",
            category="Ёмкости",
            description="Горизонтальный или буферный аппарат для приёма, хранения и разделения жидких сред.",
            origin="corporate",
            base_kind="vessel",
            element="rect",
            bounds=ves_bounds,
            fill=ves_tpl.fill,
            svg_markup=(
                '<g><rect x="12" y="16" width="72" height="48" rx="10" fill="#e3eaf0" stroke="#253046" stroke-width="2.2"/>'
                '<line x1="12" y1="40" x2="84" y2="40" stroke="#64748b" stroke-width="1.2" stroke-dasharray="4 3"/></g>'
            ),
            ports=_corporate_ports("vessel", ves_bounds),
        ),
        _builtin_component(
            id=pmp_tpl.ugo_id,
            name="Насос",
            type_label="Центробежный насос",
            category="Насосы",
            description="Насосный агрегат для подачи технологического потока между аппаратами.",
            origin="corporate",
            base_kind="pump",
            element="circle",
            bounds=pmp_bounds,
            fill=pmp_tpl.fill,
            svg_markup=(
                '<g><circle cx="48" cy="40" r="24" fill="#e0ebdf" stroke="#253046" stroke-width="2.2"/>'
                '<polygon points="40,26 66,40 40,54" fill="#253046"/></g>'
            ),
            ports=_corporate_ports("pump", pmp_bounds),
            rules_note="Круглое УГО: сохраняет равные ширину и высоту.",
        ),
        _builtin_component(
            id=li_tpl.ugo_id,
            name="Индикатор уровня",
            type_label="Датчик / индикатор уровня (LT/LI)",
            category="КИП",
            description="Контрольно-измерительный прибор контроля уровня в аппарате.",
            origin="corporate",
            base_kind="level_indicator",
            element="circle",
            bounds=li_bounds,
            fill=li_tpl.fill,
            svg_markup=(
                '<g><circle cx="48" cy="40" r="22" fill="#f3f3f5" stroke="#253046" stroke-width="2.2"/>'
                '<line x1="26" y1="40" x2="70" y2="40" stroke="#253046" stroke-width="1.5"/>'
                '<path d="M41 27 L41 35 L48 35" fill="none" stroke="#253046" stroke-width="1.8"/></g>'
            ),
            ports=_corporate_ports("level_indicator", li_bounds),
            rules_note="Подключается линией привязки к технологическому аппарату.",
        ),
        _builtin_component(
            id=pi_tpl.ugo_id,
            name="Индикатор давления",
            type_label="Датчик / индикатор давления (PT/PI)",
            category="КИП",
            description="Контрольно-измерительный прибор измерения давления в аппарате или трубопроводе.",
            origin="corporate",
            base_kind="pressure_indicator",
            element="circle",
            bounds=pi_bounds,
            fill=pi_tpl.fill,
            svg_markup=(
                '<g><circle cx="48" cy="40" r="22" fill="#f3f3f5" stroke="#253046" stroke-width="2.2"/>'
                '<line x1="26" y1="40" x2="70" y2="40" stroke="#253046" stroke-width="1.5"/>'
                '<path d="M43 35 L43 25 L50 25 A3 3 0 0 1 50 31 L43 31" fill="none" stroke="#253046" stroke-width="1.8"/></g>'
            ),
            ports=_corporate_ports("pressure_indicator", pi_bounds),
            rules_note="Подключается линией привязки к технологическому аппарату.",
        ),
    ]

    def std_ports(w: float, h: float, *, tap: str = "attachment") -> list[ComponentPort]:
        if tap == "level-tap":
            return [
                ComponentPort(id="in", name="Вход", point=(0.0, h / 2.0), direction="in", kind="process"),
                ComponentPort(id="out", name="Выход", point=(w, h / 2.0), direction="out", kind="process"),
                ComponentPort(id="level-tap", name="Отбор уровня", point=(w, h * 0.75), direction="control", kind="instrument"),
            ]
        return [
            ComponentPort(id="in", name="Вход", point=(0.0, h / 2.0), direction="in", kind="process"),
            ComponentPort(id="out", name="Выход", point=(w, h / 2.0), direction="out", kind="process"),
            ComponentPort(id="attachment", name="Присоединение КИП", point=(w / 2.0, 0.0), direction="control", kind="instrument"),
        ]

    library = [
        _builtin_component(
            id="edu.hx.v1",
            name="Теплообменник",
            type_label="Кожухотрубный теплообменник",
            category="Аппараты",
            description="Аппарат теплообмена между двумя технологическими потоками (ГОСТ 21.205 / УЗК).",
            origin="library",
            base_kind="vessel",
            element="custom",
            bounds=(0.0, 0.0, 80.0, 60.0),
            fill="#e6eff6",
            svg_markup=(
                '<g><circle cx="48" cy="40" r="24" fill="#e6eff6" stroke="#253046" stroke-width="2.2"/>'
                '<polyline points="20,40 34,40 42,27 54,53 62,40 76,40" fill="none" stroke="#253046" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></g>'
            ),
            ports=std_ports(80.0, 60.0),
        ),
        _builtin_component(
            id="edu.filter.v1",
            name="Фильтр",
            type_label="Фильтр сетчатый / патронный",
            category="Аппараты",
            description="Аппарат механической очистки технологического потока от твёрдых примесей.",
            origin="library",
            base_kind="vessel",
            element="custom",
            bounds=(0.0, 0.0, 72.0, 60.0),
            fill="#ebeef2",
            svg_markup=(
                '<g><rect x="20" y="14" width="56" height="52" rx="4" fill="#ebeef2" stroke="#253046" stroke-width="2.2"/>'
                '<line x1="20" y1="66" x2="76" y2="14" stroke="#253046" stroke-width="2" stroke-dasharray="5 3"/></g>'
            ),
            ports=std_ports(72.0, 60.0),
        ),
        _builtin_component(
            id="edu.cv.v1",
            name="Клапан регулирующий",
            type_label="Клапан с пневмоприводом",
            category="Арматура",
            description="Регулирующая арматура с мембранным исполнительным механизмом для контура АСУТП.",
            origin="library",
            base_kind="pump",
            element="custom",
            bounds=(0.0, 0.0, 64.0, 64.0),
            fill="#eef2f6",
            svg_markup=(
                '<g><polygon points="16,36 48,52 16,68" fill="#eef2f6" stroke="#253046" stroke-width="2.2" stroke-linejoin="round"/>'
                '<polygon points="80,36 48,52 80,68" fill="#eef2f6" stroke="#253046" stroke-width="2.2" stroke-linejoin="round"/>'
                '<line x1="48" y1="52" x2="48" y2="26" stroke="#253046" stroke-width="2.2"/>'
                '<path d="M32 26 A16 14 0 0 1 64 26 Z" fill="#dbeafe" stroke="#253046" stroke-width="2.2"/></g>'
            ),
            ports=std_ports(64.0, 64.0),
        ),
        _builtin_component(
            id="edu.v.1",
            name="Клапан запорный",
            type_label="Задвижка / запорный клапан",
            category="Арматура",
            description="Запорная трубопроводная арматура с ручным или дистанционным приводом.",
            origin="library",
            base_kind="pump",
            element="custom",
            bounds=(0.0, 0.0, 64.0, 64.0),
            fill="#eef2f6",
            svg_markup=(
                '<g><polygon points="16,34 48,50 16,66" fill="#eef2f6" stroke="#253046" stroke-width="2.2" stroke-linejoin="round"/>'
                '<polygon points="80,34 48,50 80,66" fill="#eef2f6" stroke="#253046" stroke-width="2.2" stroke-linejoin="round"/>'
                '<line x1="48" y1="50" x2="48" y2="24" stroke="#253046" stroke-width="2.2"/>'
                '<line x1="34" y1="24" x2="62" y2="24" stroke="#253046" stroke-width="2.6" stroke-linecap="round"/></g>'
            ),
            ports=std_ports(64.0, 64.0),
        ),
        _builtin_component(
            id="edu.mixer.v1",
            name="Смеситель",
            type_label="Статический / динамический смеситель",
            category="Аппараты",
            description="Аппарат для гомогенизации и смешения технологических потоков.",
            origin="library",
            base_kind="vessel",
            element="custom",
            bounds=(0.0, 0.0, 80.0, 60.0),
            fill="#e3eaf0",
            svg_markup=(
                '<g><rect x="16" y="18" width="64" height="44" rx="6" fill="#e3eaf0" stroke="#253046" stroke-width="2.2"/>'
                '<line x1="48" y1="10" x2="48" y2="52" stroke="#253046" stroke-width="2"/>'
                '<polyline points="34,44 48,52 62,44" fill="none" stroke="#253046" stroke-width="2" stroke-linecap="round"/></g>'
            ),
            ports=std_ports(80.0, 60.0),
        ),
        _builtin_component(
            id="edu.sep.v1",
            name="Сепаратор",
            type_label="Газожидкостной сепаратор",
            category="Ёмкости",
            description="Ёмкостной сепаратор для разделения газовой и жидкой фаз (АВТ-10 / УЗК).",
            origin="library",
            base_kind="vessel",
            element="custom",
            bounds=(0.0, 0.0, 96.0, 72.0),
            fill="#e3eaf0",
            svg_markup=(
                '<g><rect x="12" y="16" width="72" height="48" rx="18" fill="#e3eaf0" stroke="#253046" stroke-width="2.2"/>'
                '<line x1="42" y1="18" x2="42" y2="50" stroke="#253046" stroke-width="1.8" stroke-dasharray="4 2"/>'
                '<line x1="16" y1="48" x2="80" y2="48" stroke="#64748b" stroke-width="1.4"/></g>'
            ),
            ports=std_ports(96.0, 72.0),
        ),
        _builtin_component(
            id="edu.reactor.v1",
            name="Реактор",
            type_label="Каталитический реактор",
            category="Аппараты",
            description="Вертикальный реакторный аппарат со слоем катализатора и эллиптическими днищами.",
            origin="library",
            base_kind="column",
            element="custom",
            bounds=(0.0, 0.0, 56.0, 120.0),
            fill="#e7e4ef",
            svg_markup=(
                '<g><rect x="28" y="8" width="40" height="64" rx="16" fill="#e7e4ef" stroke="#253046" stroke-width="2.2"/>'
                '<line x1="28" y1="28" x2="68" y2="28" stroke="#253046" stroke-width="1.6"/>'
                '<line x1="28" y1="52" x2="68" y2="52" stroke="#253046" stroke-width="1.6"/>'
                '<line x1="34" y1="34" x2="62" y2="46" stroke="#253046" stroke-width="1.4" stroke-dasharray="3 2"/>'
                '<line x1="62" y1="34" x2="34" y2="46" stroke="#253046" stroke-width="1.4" stroke-dasharray="3 2"/></g>'
            ),
            ports=std_ports(56.0, 120.0, tap="level-tap"),
        ),
        _builtin_component(
            id="edu.cond.v1",
            name="Конденсатор",
            type_label="Конденсатор-холодильник",
            category="Аппараты",
            description="Теплообменный аппарат для конденсации паров дистиллята и отвода тепла.",
            origin="library",
            base_kind="vessel",
            element="custom",
            bounds=(0.0, 0.0, 80.0, 60.0),
            fill="#e0f0f5",
            svg_markup=(
                '<g><circle cx="48" cy="40" r="24" fill="#e0f0f5" stroke="#253046" stroke-width="2.2"/>'
                '<polyline points="26,34 48,50 70,34" fill="none" stroke="#253046" stroke-width="2" stroke-linejoin="round"/>'
                '<line x1="48" y1="18" x2="48" y2="50" stroke="#253046" stroke-width="1.8"/></g>'
            ),
            ports=std_ports(80.0, 60.0),
        ),
        _builtin_component(
            id="edu.evap.v1",
            name="Испаритель",
            type_label="Рибойлер / испаритель",
            category="Аппараты",
            description="Котловой испаритель для генерации паровой фазы в кубе колонны.",
            origin="library",
            base_kind="vessel",
            element="custom",
            bounds=(0.0, 0.0, 80.0, 60.0),
            fill="#f5ebe0",
            svg_markup=(
                '<g><path d="M16 40 C16 20 34 18 52 18 L76 18 A12 22 0 0 1 76 62 L32 62 C20 62 16 52 16 40 Z" fill="#f5ebe0" stroke="#253046" stroke-width="2.2"/>'
                '<polyline points="24,44 38,34 48,50 60,34 72,44" fill="none" stroke="#253046" stroke-width="1.8"/></g>'
            ),
            ports=std_ports(80.0, 60.0),
        ),
        _builtin_component(
            id="edu.comp.v1",
            name="Компрессор",
            type_label="Центробежный компрессор",
            category="Насосы",
            description="Агрегат сжатия и компримирования газовых потоков технологической установки.",
            origin="library",
            base_kind="pump",
            element="custom",
            bounds=(0.0, 0.0, 64.0, 64.0),
            fill="#e0ebdf",
            svg_markup=(
                '<g><circle cx="48" cy="40" r="24" fill="#e0ebdf" stroke="#253046" stroke-width="2.2"/>'
                '<line x1="30" y1="22" x2="70" y2="33" stroke="#253046" stroke-width="2"/>'
                '<line x1="30" y1="58" x2="70" y2="47" stroke="#253046" stroke-width="2"/></g>'
            ),
            ports=std_ports(64.0, 64.0),
        ),
    ]

    return tuple(corporate + library)


BUILTIN_COMPONENTS: tuple[ComponentDefinition, ...] = _build_builtin_components()
BUILTIN_MAP: dict[str, ComponentDefinition] = {item.id: item for item in BUILTIN_COMPONENTS}


def _scale_ports(ports: list[ComponentPort], old_bounds: Bounds, new_bounds: Bounds) -> list[ComponentPort]:
    _, _, ow, oh = old_bounds
    _, _, nw, nh = new_bounds
    return [
        port.model_copy(
            update={"point": (round((port.point[0] / ow) * nw, 4), round((port.point[1] / oh) * nh, 4))}
        )
        for port in ports
    ]


class ComponentRegistry:
    """Реестр встроенных и пользовательских УГО-компонентов."""

    def __init__(self, store: WorkspaceStore):
        self.store = store

    def list(
        self,
        *,
        origin: Literal["corporate", "library", "user"] | None = None,
        category: str | None = None,
    ) -> list[ComponentDefinition]:
        with self.store.connect() as db:
            user_items = list_records(
                db,
                "SELECT data FROM custom_components ORDER BY rowid",
                (),
                ComponentDefinition,
            )
        all_items = [*BUILTIN_COMPONENTS, *user_items]
        if origin is not None:
            all_items = [item for item in all_items if item.origin == origin]
        if category is not None:
            all_items = [item for item in all_items if item.category == category]
        return all_items

    def get(self, component_id: str) -> ComponentDefinition | None:
        if component_id in BUILTIN_MAP:
            return BUILTIN_MAP[component_id]
        with self.store.connect() as db:
            row = db.execute(
                "SELECT data FROM custom_components WHERE id = ?", (component_id,)
            ).fetchone()
        return ComponentDefinition.model_validate_json(row[0]) if row else None

    def require(self, component_id: str) -> ComponentDefinition:
        item = self.get(component_id)
        if item is None:
            raise ApiError(404, "not_found", "Компонент УГО не найден")
        return item

    def create(self, body: ComponentCreate, key: str | None = None) -> ComponentDefinition:
        markup: str | None = None
        element = body.element
        if body.svg_import is not None:
            markup = sanitize_svg_import(body.svg_import, allow_fragment=False)
            element = "custom"
        elif body.svg_markup is not None:
            markup = sanitize_svg_import(body.svg_markup, allow_fragment=True)

        bounds = (0.0, 0.0, float(body.bounds[2]), float(body.bounds[3]))
        ports = body.ports if body.ports is not None else _default_ports(bounds)

        def _create() -> ComponentDefinition:
            at = now()
            comp_id = f"user.{uuid4().hex[:12]}"
            component = ComponentDefinition(
                id=comp_id,
                ugo_id=body.ugo_id or comp_id,
                name=body.name,
                type_label=body.type_label,
                category=body.category,
                description=body.description,
                version=body.version,
                author=body.author,
                origin="user",
                readonly=False,
                derived_from_id=None,
                base_kind=body.base_kind,
                element=element,
                bounds=bounds,
                fill=body.fill,
                svg_markup=markup,
                ports=ports,
                rules_note=body.rules_note,
                created_at=at,
                updated_at=at,
            )
            with self.store.write() as (db, _):
                if key is not None:
                    return idempotent(
                        db,
                        "components:create",
                        key,
                        encode(body),
                        ComponentDefinition,
                        lambda: self._insert_component(db, component),
                    )
                return self._insert_component(db, component)

        return _create()

    def clone(
        self,
        component_id: str,
        body: ComponentCloneInput | None = None,
        key: str | None = None,
    ) -> ComponentDefinition:
        source = self.require(component_id)
        clone_name = (body.name if body and body.name else f"{source.name} (копия)")[:120]
        clone_author = body.author if body and body.author else "Пользователь"
        fingerprint = encode(body) if body is not None else "{}"

        def _insert_clone(db) -> ComponentDefinition:
            at = now()
            comp_id = f"user.{uuid4().hex[:12]}"
            cloned = ComponentDefinition(
                id=comp_id,
                ugo_id=comp_id,
                name=clone_name,
                type_label=source.type_label,
                category=source.category,
                description=source.description,
                version="1.0",
                author=clone_author,
                origin="user",
                readonly=False,
                derived_from_id=source.id,
                base_kind=source.base_kind,
                element=source.element,
                bounds=source.bounds,
                fill=source.fill,
                svg_markup=source.svg_markup,
                ports=[p.model_copy() for p in source.ports],
                rules_note=source.rules_note,
                created_at=at,
                updated_at=at,
            )
            return self._insert_component(db, cloned)

        with self.store.write() as (db, _):
            if key is not None:
                return idempotent(
                    db,
                    f"components:clone:{component_id}",
                    key,
                    fingerprint,
                    ComponentDefinition,
                    lambda: _insert_clone(db),
                )
            return _insert_clone(db)

    def update(self, component_id: str, body: ComponentUpdate) -> ComponentDefinition:
        with self.store.write() as (db, _):
            existing = self._require_editable(db, component_id)
            updates: dict[str, object] = {}
            for field in (
                "name",
                "type_label",
                "category",
                "description",
                "version",
                "author",
                "base_kind",
                "element",
                "fill",
                "rules_note",
            ):
                val = getattr(body, field)
                if val is not None:
                    updates[field] = val

            if body.svg_import is not None:
                updates["svg_markup"] = sanitize_svg_import(body.svg_import, allow_fragment=False)
                if body.element is None:
                    updates["element"] = "custom"
            elif body.svg_markup is not None:
                updates["svg_markup"] = sanitize_svg_import(body.svg_markup, allow_fragment=True)

            new_bounds = (
                (0.0, 0.0, float(body.bounds[2]), float(body.bounds[3]))
                if body.bounds is not None
                else existing.bounds
            )
            if body.bounds is not None:
                updates["bounds"] = new_bounds
            if body.ports is not None:
                updates["ports"] = body.ports
            elif body.bounds is not None and body.bounds != existing.bounds:
                updates["ports"] = _scale_ports(existing.ports, existing.bounds, new_bounds)

            updates["updated_at"] = now()
            updated = ComponentDefinition.model_validate(
                existing.model_dump() | updates
            )
            db.execute(
                "UPDATE custom_components SET data = ? WHERE id = ?",
                (encode(updated), component_id),
            )
            return updated

    def delete(self, component_id: str) -> ComponentDeleteResult:
        with self.store.write() as (db, _):
            self._require_editable(db, component_id)
            db.execute("DELETE FROM custom_components WHERE id = ?", (component_id,))
            return ComponentDeleteResult(deleted=True, id=component_id)

    @staticmethod
    def _insert_component(db, component: ComponentDefinition) -> ComponentDefinition:
        db.execute(
            "INSERT INTO custom_components VALUES (?, ?)",
            (component.id, encode(component)),
        )
        return component

    def _require_editable(self, db, component_id: str) -> ComponentDefinition:
        if component_id in BUILTIN_MAP:
            raise ApiError(
                403,
                "component_readonly",
                "Встроенный компонент нельзя изменять или удалять — создайте пользовательскую копию",
            )
        row = db.execute(
            "SELECT data FROM custom_components WHERE id = ?", (component_id,)
        ).fetchone()
        if row is None:
            raise ApiError(404, "not_found", "Компонент УГО не найден")
        component = ComponentDefinition.model_validate_json(row[0])
        if component.readonly or component.origin != "user":
            raise ApiError(
                403,
                "component_readonly",
                "Компонент защищён от изменений",
            )
        return component
