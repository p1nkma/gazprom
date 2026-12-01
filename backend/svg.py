import math
import re
from uuid import UUID
from xml.etree import ElementTree as ET

from defusedxml import ElementTree as SafeET
from defusedxml.common import DefusedXmlException

from .contracts import (
    Bounds,
    Edge,
    Endpoint,
    Evidence,
    Intent,
    Node,
    Point,
    Port,
    Scene,
    Scope,
)
from .errors import ApiError
from .profile import CATALOG, VIEWPORT, ports_for

SVG_NS = "http://www.w3.org/2000/svg"
NS = f"{{{SVG_NS}}}"
ET.register_namespace("", SVG_NS)
ROLE_TO_KIND = {template.role: kind for kind, template in CATALOG.items()}
STYLE = {"fill", "stroke", "stroke-width"}
TEXT_STYLE = {"font-family", "font-size", "text-anchor", "dominant-baseline"}
INHERITED_STYLE = STYLE | TEXT_STYLE
GEOMETRY = {
    "g": (),
    "rect": ("x", "y", "width", "height"),
    "circle": ("cx", "cy", "r"),
    "line": ("x1", "y1", "x2", "y2"),
    "polyline": (),
    "text": ("x", "y"),
}
EDGE_ATTRIBUTES = STYLE | {
    "id",
    "data-role",
    "data-from",
    "data-to",
    "data-from-port",
    "data-to-port",
    "data-direction",
    "stroke-dasharray",
}
LINE_DASHARRAYS = {"solid": None, "dashed": "6 4", "dotted": "2 3"}
DASHARRAY_TO_STYLE = {value: key for key, value in LINE_DASHARRAYS.items() if value}
COMPONENT_NODE_ATTRS = {"data-component-id", "data-ports", "data-fill"}
ATTRIBUTES = {
    "g": INHERITED_STYLE | {"id", "data-ugo-visual"},
    "rect": STYLE | {"id", "data-role"} | COMPONENT_NODE_ATTRS,
    "circle": STYLE | {"id", "data-role"} | COMPONENT_NODE_ATTRS,
    "line": EDGE_ATTRIBUTES,
    "polyline": EDGE_ATTRIBUTES | {"points"},
    "text": INHERITED_STYLE | {"id", "data-for", "data-role"},
}
VISUAL_TAGS = {"g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon"}
VISUAL_COMMON_ATTRS = {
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
    "transform",
}
VISUAL_TAG_ATTRS = {
    "g": VISUAL_COMMON_ATTRS | {"data-ugo-visual"},
    "path": VISUAL_COMMON_ATTRS | {"d"},
    "rect": VISUAL_COMMON_ATTRS | {"x", "y", "width", "height", "rx", "ry"},
    "circle": VISUAL_COMMON_ATTRS | {"cx", "cy", "r"},
    "ellipse": VISUAL_COMMON_ATTRS | {"cx", "cy", "rx", "ry"},
    "line": VISUAL_COMMON_ATTRS | {"x1", "y1", "x2", "y2"},
    "polyline": VISUAL_COMMON_ATTRS | {"points"},
    "polygon": VISUAL_COMMON_ATTRS | {"points"},
}
IDENTIFIER = re.compile(r"[A-Za-z][A-Za-z0-9_-]{0,63}")
COMPONENT_IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
NUMBER = re.compile(r"[+-]?(?:[0-9]*\.[0-9]+|[0-9]+\.?)(?:[Ee][+-]?[0-9]+)?")
COLOR = re.compile(r"#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})|none")
FONT_FAMILY = re.compile(r"[A-Za-zА-Яа-яЁё0-9 ,'\"._-]{1,80}")
TRANSFORM = re.compile(r"(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^()]*)\)")
SEPARATOR = re.compile(r"(?:\s*,\s*|\s+)")
XML_HEADER = re.compile(r"^<\?xml\s[^?]*\?>")
XML_ENCODING = re.compile(r"""\bencoding\s*=\s*(['"])([^'"]+)\1""")
Matrix = tuple[float, float, float, float, float, float]
IDENTITY: Matrix = (1, 0, 0, 1, 0, 0)
MAX_ELEMENTS = 1000
MAX_DEPTH = 32
MAX_SVG_BYTES = 1024 * 1024


def unsupported(message: str) -> ApiError:
    return ApiError(400, "unsupported_svg", message)


def number(raw: str) -> float:
    if not NUMBER.fullmatch(raw):
        raise unsupported("Ожидалось число в единицах viewBox")
    value = float(raw)
    if not math.isfinite(value) or abs(value) > 1_000_000:
        raise unsupported("Координата вне диапазона учебного профиля")
    return value


def positive(value: float) -> float:
    if value < 0.001:
        raise unsupported("Минимальный положительный размер примитива - 0,001")
    return value


def multiply(left: Matrix, right: Matrix) -> Matrix:
    a, b, c, d, e, f = left
    g, h, i, j, k, l = right
    result = (
        a * g + c * h,
        b * g + d * h,
        a * i + c * j,
        b * i + d * j,
        a * k + c * l + e,
        b * k + d * l + f,
    )
    if not all(math.isfinite(value) and abs(value) <= 1_000_000 for value in result):
        raise unsupported("Преобразование SVG выходит за допустимый диапазон")
    if abs(result[0] * result[3] - result[1] * result[2]) < 1e-12:
        raise unsupported("Преобразование SVG должно сохранять двумерную геометрию")
    return result


def translation(x: float, y: float) -> Matrix:
    return (1, 0, 0, 1, x, y)


def transform_matrix(name: str, values: tuple[float, ...]) -> Matrix:
    if name == "matrix" and len(values) == 6:
        a, b, c, d, e, f = values
        return a, b, c, d, e, f
    if name == "translate" and len(values) in {1, 2}:
        return translation(values[0], values[1] if len(values) == 2 else 0)
    if name == "scale" and len(values) in {1, 2}:
        return (values[0], 0, 0, values[-1], 0, 0)
    if name == "rotate" and len(values) in {1, 3}:
        angle = math.radians(values[0] % 360)
        sine = math.sin(angle)
        cosine = math.cos(angle)
        sine = 0 if abs(sine) < 1e-15 else sine
        cosine = 0 if abs(cosine) < 1e-15 else cosine
        rotation = (cosine, sine, -sine, cosine, 0, 0)
        if len(values) == 1:
            return rotation
        _, x, y = values
        return multiply(multiply(translation(x, y), rotation), translation(-x, -y))
    if name in {"skewX", "skewY"} and len(values) == 1:
        tangent = math.tan(math.radians(values[0] % 180))
        return (1, 0, tangent, 1, 0, 0) if name == "skewX" else (1, tangent, 0, 1, 0, 0)
    raise unsupported("Неподдерживаемый набор параметров преобразования SVG")


def parse_transform(raw: str) -> Matrix:
    result = IDENTITY
    position = 0
    text = raw.strip()
    for _ in range(16):
        match = TRANSFORM.match(text, position)
        if match is None:
            break
        name, parameters = match.groups()
        values = tuple(map(number, SEPARATOR.split(parameters.strip())))
        result = multiply(result, transform_matrix(name, values))
        position = match.end()
        if position == len(text):
            return result
        separator = SEPARATOR.match(text, position)
        if separator is not None:
            position = separator.end()
    raise unsupported("Ожидался список до 16 поддерживаемых преобразований SVG")


def transformed(point: Point, matrix: Matrix) -> Point:
    x, y = point
    a, b, c, d, e, f = matrix
    return a * x + c * y + e, b * x + d * y + f


def middle(bounds: Bounds) -> Point:
    x, y, w, h = bounds
    return x + w / 2, y + h / 2


def port(kind: str, bounds: Bounds) -> Port:
    expected = attachment_port(kind)
    return next(item for item in ports_for(kind, bounds) if item.id == expected)


def attachment_port(kind: str) -> str:
    return {"column": "level-tap", "level_indicator": "signal"}.get(kind, "attachment")


def evidence(artifact_id: UUID, element: str | None, bbox: Bounds | None) -> Evidence:
    return Evidence(artifact_id=artifact_id, svg_element_id=element, bbox=bbox)


def make_scene(intent: Intent, artifact_id: UUID) -> Scene:
    nodes = []
    for obj in intent.objects:
        template = CATALOG[obj.kind]
        nodes.append(
            Node(
                id=obj.id,
                kind=obj.kind,
                ugo_id=template.ugo_id,
                tag_raw=obj.tag,
                body_bounds=template.bounds if obj.kind == "column" else None,
                rendered_bounds=template.bounds,
                ports=[port(obj.kind, template.bounds)],
                evidence=[evidence(artifact_id, obj.id, template.bounds)],
            )
        )
    columns_and_instruments = {node.id: node for node in nodes}
    link = intent.links[0]
    column = columns_and_instruments[link.column_id].ports[0]
    instrument = columns_and_instruments[link.instrument_id].ports[0]
    points = (column.point, instrument.point)
    edge = Edge(
        id=link.id,
        source=Endpoint(node_id=link.column_id, port_id=column.id),
        to=Endpoint(node_id=link.instrument_id, port_id=instrument.id),
        points=points,
        evidence=[evidence(artifact_id, link.id, line_bounds(points))],
    )
    return Scene(viewport=VIEWPORT, nodes=nodes, edges=[edge])


def coordinates(**values: float) -> dict[str, str]:
    return {key: str(value) for key, value in values.items()}


def orthogonal_route(start: Point, end: Point) -> tuple[Point, ...]:
    if start[0] == end[0] or start[1] == end[1]:
        return start, end
    middle_x = (start[0] + end[0]) / 2
    return tuple(dict.fromkeys((start, (middle_x, start[1]), (middle_x, end[1]), end)))


def serialize_route(points: tuple[Point, ...]) -> str:
    return " ".join(f"{x},{y}" for x, y in points)


def _arrow_segments(tip: Point, prev: Point, *, size: float = 7.0, wing: float = 3.2) -> tuple[tuple[Point, Point], tuple[Point, Point]] | None:
    dx, dy = tip[0] - prev[0], tip[1] - prev[1]
    length = math.hypot(dx, dy)
    if length < 1e-6:
        return None
    ux, uy = dx / length, dy / length
    nx, ny = -uy, ux
    base = (tip[0] - ux * size, tip[1] - uy * size)
    return (
        ((base[0] + nx * wing, base[1] + ny * wing), tip),
        ((base[0] - nx * wing, base[1] - ny * wing), tip),
    )


def _segments(route: tuple[Point, ...]) -> list[tuple[Point, Point]]:
    return [(route[i], route[i + 1]) for i in range(len(route) - 1)]


def _segment_contains(seg: tuple[Point, Point], pt: Point, tol: float = 1e-6) -> bool:
    (x1, y1), (x2, y2) = seg
    if abs(y1 - y2) <= tol and abs(pt[1] - y1) <= tol:
        return min(x1, x2) - tol <= pt[0] <= max(x1, x2) + tol
    if abs(x1 - x2) <= tol and abs(pt[0] - x1) <= tol:
        return min(y1, y2) - tol <= pt[1] <= max(y1, y2) + tol
    return False


def _route_decorations(
    routes: list[tuple[Edge, tuple[Point, ...]]],
) -> tuple[list[Point], list[Point]]:
    junctions: list[Point] = []
    crossings: list[Point] = []
    for i, (edge_a, route_a) in enumerate(routes):
        segs_a = _segments(route_a)
        for edge_b, route_b in routes[i + 1 :]:
            shared_start = (
                edge_a.source is not None
                and edge_b.source is not None
                and edge_a.source == edge_b.source
            )
            shared_end = (
                edge_a.to is not None
                and edge_b.to is not None
                and edge_a.to == edge_b.to
            )
            if shared_start or shared_end:
                for pt in route_b[1:-1]:
                    if any(_segment_contains(seg, pt) for seg in segs_a) and pt not in junctions:
                        junctions.append(pt)
                segs_b = _segments(route_b)
                for pt in route_a[1:-1]:
                    if any(_segment_contains(seg, pt) for seg in segs_b) and pt not in junctions:
                        junctions.append(pt)
                continue
            for (ax1, ay1), (ax2, ay2) in segs_a:
                a_horiz = abs(ay1 - ay2) <= 1e-6
                a_vert = abs(ax1 - ax2) <= 1e-6
                if not (a_horiz or a_vert):
                    continue
                for (bx1, by1), (bx2, by2) in _segments(route_b):
                    b_horiz = abs(by1 - by2) <= 1e-6
                    b_vert = abs(bx1 - bx2) <= 1e-6
                    if (
                        a_horiz
                        and b_vert
                        and min(ax1, ax2) + 6 < bx1 < max(ax1, ax2) - 6
                        and min(by1, by2) + 6 < ay1 < max(by1, by2) - 6
                    ):
                        pt = (bx1, ay1)
                        if pt not in crossings:
                            crossings.append(pt)
                    elif (
                        a_vert
                        and b_horiz
                        and min(bx1, bx2) + 6 < ax1 < max(bx1, bx2) - 6
                        and min(ay1, ay2) + 6 < by1 < max(ay1, ay2) - 6
                    ):
                        pt = (ax1, by1)
                        if pt not in crossings:
                            crossings.append(pt)
    return junctions, crossings


def serialize_ports(ports: list[Port], bounds: Bounds) -> str:
    x, y, w, h = bounds
    return ";".join(
        f"{p.id}:{(p.point[0] - x) / w},{(p.point[1] - y) / h}" for p in ports
    )


def parse_ports(raw: str, local_bounds: Bounds, matrix: Matrix) -> list[Port]:
    if not raw.strip():
        return []
    lx, ly, lw, lh = local_bounds
    result: list[Port] = []
    for item in raw.split(";"):
        if ":" not in item:
            raise unsupported("Некорректный формат портов компонента SVG")
        pid, coords = item.split(":", 1)
        if not IDENTIFIER.fullmatch(pid) or "," not in coords:
            raise unsupported("Некорректный идентификатор или координаты порта SVG")
        rx_raw, ry_raw = coords.split(",", 1)
        rx, ry = number(rx_raw), number(ry_raw)
        result.append(Port(id=pid, point=transformed((lx + rx * lw, ly + ry * lh), matrix)))
    return result


def _append_visual_markup(parent: ET.Element, markup: str) -> None:
    try:
        parsed = SafeET.fromstring(
            markup, forbid_dtd=True, forbid_entities=True, forbid_external=True
        )
    except (DefusedXmlException, ET.ParseError) as exc:
        raise unsupported("Некорректная SVG-разметка компонента") from exc

    def _copy(src: ET.Element, dst_parent: ET.Element) -> None:
        local = src.tag.rsplit("}", 1)[-1]
        if local not in VISUAL_TAGS:
            return
        allowed = VISUAL_TAG_ATTRS[local]
        attrs = {k: v for k, v in src.attrib.items() if k in allowed}
        node = ET.SubElement(dst_parent, f"{NS}{local}", attrs)
        for child in src:
            _copy(child, node)

    _copy(parsed, parent)


def export_svg(
    scene: Scene,
    *,
    orthogonal_edges: bool = False,
    custom_markups: dict[str, str] | None = None,
) -> bytes:
    root = ET.Element(f"{NS}svg", viewBox=" ".join(map(str, scene.viewport)))
    if scene.scope.frame_complete:
        root.set("data-frame-complete", "true")
    node_map = {node.id: node for node in scene.nodes}
    custom_node_ids = {
        node.id
        for node in scene.nodes
        if (custom_markups and node.id in custom_markups)
        or (node.ugo_id and node.ugo_id != CATALOG[node.kind].ugo_id)
        or node.ports != ports_for(node.kind, node.rendered_bounds)
    }
    plotted_routes: list[tuple[Edge, tuple[Point, ...]]] = []
    for edge in scene.edges:
        if edge.source is None or edge.to is None:
            raise ValueError("У генерируемой связи должны быть оба конца")
        (x1, y1), (x2, y2) = edge.points
        flow = edge.kind == "process_flow"
        route = (
            edge.route
            if edge.route and len(edge.route) >= 2
            else (orthogonal_route(*edge.points) if orthogonal_edges else edge.points)
        )
        plotted_routes.append((edge, route))
        geometry = (
            {"points": serialize_route(route), "fill": "none"}
            if orthogonal_edges
            else coordinates(x1=x1, y1=y1, x2=x2, y2=y2)
        )
        stroke_width = edge.stroke_width if edge.stroke_width is not None else 2
        stroke_width_str = (
            str(int(stroke_width))
            if float(stroke_width).is_integer()
            else str(stroke_width)
        )
        dasharray = LINE_DASHARRAYS.get(edge.line_style or "solid")
        src_node = node_map.get(edge.source.node_id)
        dst_node = node_map.get(edge.to.node_id)
        default_from_port = "out" if flow else (attachment_port(src_node.kind) if src_node else "")
        default_to_port = "in" if flow else (attachment_port(dst_node.kind) if dst_node else "")
        port_attrs: dict[str, str] = {}
        if edge.source.node_id in custom_node_ids or edge.source.port_id != default_from_port:
            port_attrs["data-from-port"] = edge.source.port_id
        if edge.to.node_id in custom_node_ids or edge.to.port_id != default_to_port:
            port_attrs["data-to-port"] = edge.to.port_id
        ET.SubElement(
            root,
            f"{NS}polyline" if orthogonal_edges else f"{NS}line",
            {
                "id": edge.id,
                "data-role": "process-flow" if flow else "attachment",
                "data-from": edge.source.node_id,
                "data-to": edge.to.node_id,
                **port_attrs,
                "stroke": "#253046",
                "stroke-width": stroke_width_str,
                **({"stroke-dasharray": dasharray} if dasharray else {}),
                **(
                    {"data-direction": edge.direction}
                    if flow or edge.direction != "none"
                    else {}
                ),
                **geometry,
            },
        )
    if orthogonal_edges and plotted_routes:
        reserve = sum(8 if node.id in custom_node_ids else 2 for node in scene.nodes) + 10
        junctions, crossings = _route_decorations(plotted_routes)
        for pt in crossings:
            if len(root) + reserve + 4 >= MAX_ELEMENTS:
                break
            cx, cy = pt
            ET.SubElement(
                root,
                f"{NS}line",
                {
                    **coordinates(x1=cx - 5, y1=cy, x2=cx + 5, y2=cy),
                    "stroke": "#ffffff",
                    "stroke-width": "5",
                },
            )
            for p1, p2 in (
                ((cx - 5, cy), (cx - 5, cy - 4)),
                ((cx - 5, cy - 4), (cx + 5, cy - 4)),
                ((cx + 5, cy - 4), (cx + 5, cy)),
            ):
                ET.SubElement(
                    root,
                    f"{NS}line",
                    {
                        **coordinates(x1=p1[0], y1=p1[1], x2=p2[0], y2=p2[1]),
                        "stroke": "#253046",
                        "stroke-width": "2",
                    },
                )
        for pt in junctions:
            if len(root) + reserve + 1 >= MAX_ELEMENTS:
                break
            ET.SubElement(
                root,
                f"{NS}circle",
                {**coordinates(cx=pt[0], cy=pt[1], r=3.5), "fill": "#253046"},
            )
        for edge, route in plotted_routes:
            arrows: list[tuple[Point, Point]] = []
            if edge.direction in {"forward", "both"} and (
                segs := _arrow_segments(route[-1], route[-2])
            ):
                arrows.extend(segs)
            if edge.direction in {"backward", "both"} and (
                segs := _arrow_segments(route[0], route[1])
            ):
                arrows.extend(segs)
            for p1, p2 in arrows:
                if len(root) + reserve + 1 >= MAX_ELEMENTS:
                    break
                ET.SubElement(
                    root,
                    f"{NS}line",
                    {
                        **coordinates(x1=p1[0], y1=p1[1], x2=p2[0], y2=p2[1]),
                        "stroke": "#253046",
                        "stroke-width": "2",
                    },
                )
    for node in scene.nodes:
        template = CATALOG[node.kind]
        x, y, w, h = node.rendered_bounds
        cx, cy = middle(node.rendered_bounds)
        markup = (custom_markups or {}).get(node.id)
        is_custom = node.id in custom_node_ids
        if markup:
            extra_attrs = {
                "data-component-id": node.ugo_id or template.ugo_id,
                "data-ports": serialize_ports(node.ports, node.rendered_bounds),
            }
            if node.fill:
                extra_attrs["data-fill"] = node.fill
            ET.SubElement(
                root,
                f"{NS}rect",
                {
                    "id": node.id,
                    "data-role": template.role,
                    "fill": "none",
                    "stroke": "none",
                    **extra_attrs,
                    **coordinates(x=x, y=y, width=w, height=h),
                },
            )
            visual_group = ET.SubElement(
                root,
                f"{NS}g",
                {
                    "data-ugo-visual": "true",
                    "transform": f"translate({x} {y}) scale({w / 96.0} {h / 80.0})",
                },
            )
            _append_visual_markup(visual_group, markup)
        else:
            geometry = (
                coordinates(x=x, y=y, width=w, height=h)
                if template.element == "rect"
                else coordinates(cx=cx, cy=cy, r=w / 2)
            )
            extra_attrs = {}
            if is_custom:
                if node.ugo_id:
                    extra_attrs["data-component-id"] = node.ugo_id
                extra_attrs["data-ports"] = serialize_ports(node.ports, node.rendered_bounds)
            ET.SubElement(
                root,
                f"{NS}{template.element}",
                {
                    "id": node.id,
                    "data-role": template.role,
                    "fill": node.fill or template.fill,
                    "stroke": "#253046",
                    "stroke-width": "2",
                    **extra_attrs,
                    **geometry,
                },
            )
        label_x, label_y = node.label_position or (cx, cy)
        ET.SubElement(
            root,
            f"{NS}text",
            {
                "data-for": node.id,
                "text-anchor": "middle",
                "dominant-baseline": "middle",
                "font-family": "sans-serif",
                "font-size": "12",
                "fill": "#253046",
                **coordinates(x=label_x, y=label_y),
            },
        ).text = node.tag_raw
    ET.indent(root)
    return ET.tostring(root, encoding="utf-8")


def parse_root(data: bytes) -> tuple[ET.Element, Bounds]:
    if len(data) > MAX_SVG_BYTES:
        raise ApiError(413, "file_too_large", "SVG должен занимать не более 1 МиБ")
    try:
        xml = data.decode("utf-8-sig")
        declaration = XML_HEADER.match(xml)
        if declaration:
            encoding = XML_ENCODING.search(declaration[0])
            if encoding and encoding[2].lower() != "utf-8":
                raise ApiError(400, "invalid_svg", "Кодировка SVG должна быть UTF-8")
        if "<?" in xml[declaration.end() if declaration else 0 :]:
            raise unsupported("Инструкции обработки XML выходят за границы профиля")
        root = SafeET.fromstring(
            xml, forbid_dtd=True, forbid_entities=True, forbid_external=True
        )
    except (DefusedXmlException, ET.ParseError, UnicodeError, LookupError) as exc:
        raise ApiError(
            400, "invalid_svg", "Ожидался корректный UTF-8 SVG без DTD и сущностей"
        ) from exc
    if root.tag != f"{NS}svg":
        raise ApiError(400, "invalid_svg", "Корневой элемент должен быть SVG")
    if (
        "viewBox" not in root.attrib
        or root.attrib.keys() - {"viewBox", "data-frame-complete"}
        or root.get("data-frame-complete", "false") not in {"false", "true"}
        or (root.text or "").strip()
    ):
        raise unsupported(
            "Корневой элемент должен содержать viewBox и допустимые атрибуты"
        )
    parts = SEPARATOR.split(root.attrib["viewBox"].strip())
    if len(parts) != 4 or len(root) > MAX_ELEMENTS:
        raise unsupported("Ожидался viewBox из четырёх чисел и до 1000 примитивов")
    x, y, w, h = map(number, parts)
    return root, (x, y, positive(w), positive(h))


def validate_element(element: ET.Element) -> tuple[str, tuple[float, ...]]:
    name = element.tag.removeprefix(NS)
    if (
        name not in GEOMETRY
        or element.tag != NS + name
        or (name != "g" and len(element))
    ):
        raise unsupported(
            "Поддерживаются группы g и примитивы rect, circle, line, polyline, text"
        )
    attributes = element.attrib
    if set(attributes).difference(ATTRIBUTES[name], GEOMETRY[name], {"transform"}):
        raise unsupported(
            "Атрибуты, стили или преобразования выходят за границы профиля"
        )
    if (element.tail or "").strip() or (
        name != "text" and (element.text or "").strip()
    ):
        raise unsupported("Текст поддерживается внутри элемента text")
    for key in ("id", "data-from", "data-to", "data-for", "data-from-port", "data-to-port"):
        if key in attributes and not IDENTIFIER.fullmatch(attributes[key]):
            raise unsupported("Некорректный идентификатор элемента или ссылки SVG")
    if "data-component-id" in attributes and not COMPONENT_IDENTIFIER.fullmatch(
        attributes["data-component-id"]
    ):
        raise unsupported("Некорректный идентификатор компонента SVG")
    if "data-ugo-visual" in attributes and attributes["data-ugo-visual"] != "true":
        raise unsupported("Недопустимый атрибут графической группы УГО")
    for key in ("fill", "stroke", "data-fill"):
        if key in attributes and not COLOR.fullmatch(attributes[key]):
            raise unsupported(
                "Поддерживается только заливка или обводка сплошным цветом"
            )
    for key in ("stroke-width", "font-size"):
        if key in attributes:
            positive(number(attributes[key]))
    if "font-family" in attributes and not FONT_FAMILY.fullmatch(
        attributes["font-family"]
    ):
        raise unsupported("Недопустимое семейство шрифтов SVG")
    if "text-anchor" in attributes and attributes["text-anchor"] not in {
        "start",
        "middle",
        "end",
    }:
        raise unsupported("Недопустимое значение text-anchor")
    if "dominant-baseline" in attributes and attributes["dominant-baseline"] not in {
        "auto",
        "middle",
        "central",
        "alphabetic",
        "hanging",
        "mathematical",
        "text-top",
        "text-bottom",
        "ideographic",
        "text-after-edge",
        "text-before-edge",
    }:
        raise unsupported("Недопустимое значение dominant-baseline")
    if "stroke-dasharray" in attributes and attributes["stroke-dasharray"] not in DASHARRAY_TO_STYLE:
        raise unsupported("Недопустимый тип штриховки линии SVG")
    if "data-direction" in attributes and attributes["data-direction"] not in {
        "none",
        "forward",
        "backward",
        "both",
    }:
        raise unsupported("Недопустимое направление линии SVG")
    if not all(key in attributes for key in GEOMETRY[name]):
        raise unsupported("В примитиве отсутствуют обязательные координаты или размеры")
    if name == "polyline":
        if attributes.get("fill") != "none" or attributes.get("data-role") not in {
            "attachment", "process-flow",
        }:
            raise unsupported("Ломаная должна обозначать связь и не иметь заливки")
        points = SEPARATOR.split(attributes.get("points", "").strip())
        if not 4 <= len(points) <= 128 or len(points) % 2:
            raise unsupported("Ожидалось от двух до 64 пар координат ломаной")
        return name, tuple(map(number, points))
    values = tuple(number(attributes[key]) for key in GEOMETRY[name])
    for key in ("width", "height", "r"):
        if key in attributes:
            positive(number(attributes[key]))
    return name, values


def point_bounds(points: tuple[Point, ...]) -> Bounds:
    xs, ys = zip(*points, strict=True)
    x, y = min(xs), min(ys)
    return x, y, max(xs) - x, max(ys) - y


def shape_bounds(
    name: str, values: tuple[float, ...], matrix: Matrix
) -> tuple[Bounds, Bounds]:
    if name == "rect":
        x, y, w, h = values
        if matrix == IDENTITY:
            return (x, y, w, h), (x, y, w, h)
        bounds = point_bounds(
            tuple(
                transformed(p, matrix)
                for p in (
                    (x, y),
                    (x + w, y),
                    (x + w, y + h),
                    (x, y + h),
                )
            )
        )
        return (x, y, w, h), bounds
    cx, cy, r = values
    a, b, c, d, _, _ = matrix
    x, y = transformed((cx, cy), matrix)
    dx, dy = r * math.hypot(a, c), r * math.hypot(b, d)
    return (cx - r, cy - r, 2 * r, 2 * r), (x - dx, y - dy, 2 * dx, 2 * dy)


def read_node(
    name: str,
    values: tuple[float, ...],
    attributes: dict[str, str],
    matrix: Matrix,
    artifact_id: UUID,
) -> Node:
    kind = ROLE_TO_KIND.get(attributes["data-role"])
    has_custom_meta = "data-component-id" in attributes or "data-ports" in attributes
    if (
        kind is None
        or (not has_custom_meta and CATALOG[kind].element != name)
        or (has_custom_meta and name not in {"rect", "circle"})
        or "id" not in attributes
    ):
        raise unsupported(
            "Маркировка УГО не соответствует примитиву или отсутствует ID"
        )
    local_bounds, bounds = shape_bounds(name, values, matrix)
    a, b, c, d, _, _ = matrix
    sizes = local_bounds[2] * math.hypot(a, b), local_bounds[3] * math.hypot(c, d)
    node_id = attributes["id"]
    ugo_id = attributes.get("data-component-id", CATALOG[kind].ugo_id)
    ports = (
        parse_ports(attributes["data-ports"], local_bounds, matrix)
        if "data-ports" in attributes
        else [
            Port(id=item.id, point=transformed(item.point, matrix))
            for item in ports_for(kind, local_bounds)
        ]
    )
    is_standard_column = kind == "column" and ugo_id == CATALOG["column"].ugo_id
    return Node(
        id=node_id,
        kind=kind,
        ugo_id=ugo_id,
        tag_raw=None,
        body_bounds=bounds if is_standard_column else None,
        body_size=sizes if is_standard_column else None,
        rendered_bounds=bounds,
        fill=attributes.get("data-fill", attributes.get("fill", "#000000")).lower(),
        ports=ports,
        evidence=[evidence(artifact_id, node_id, bounds)],
    )


def line_bounds(points: tuple[Point, Point]) -> Bounds:
    (x1, y1), (x2, y2) = points
    return min(x1, x2), min(y1, y2), abs(x1 - x2), abs(y1 - y2)


def endpoint(node: Node | None, port_id: str, point: Point) -> Endpoint | None:
    if node is not None and any(
        item.id == port_id and math.dist(item.point, point) <= 1e-6
        for item in node.ports
    ):
        return Endpoint(node_id=node.id, port_id=port_id)
    return None


def on_canvas(point: Point, viewport: Bounds) -> bool:
    x, y, w, h = viewport
    return x <= point[0] <= x + w and y <= point[1] <= y + h


def visible(attributes: dict[str, str], default_fill: str = "black") -> bool:
    return (
        attributes.get("fill", default_fill) != "none"
        or attributes.get("stroke", "none") != "none"
    )


def validate_visual_element(element: ET.Element) -> str:
    name = element.tag.removeprefix(NS)
    if (
        element.tag != NS + name
        or name not in VISUAL_TAGS
        or (name != "g" and len(element))
    ):
        raise unsupported("Недопустимый элемент внутри графической группы УГО")
    if set(element.attrib) - VISUAL_TAG_ATTRS[name]:
        raise unsupported("Недопустимый атрибут внутри графической группы УГО")
    if (element.tail or "").strip() or (element.text or "").strip():
        raise unsupported("Текст не допускается внутри графической группы УГО")
    if "transform" in element.attrib:
        parse_transform(element.attrib["transform"])
    for key in ("fill", "stroke"):
        if key in element.attrib:
            val = element.attrib[key].lower()
            if "url(" in val or "javascript:" in val or "expression(" in val:
                raise unsupported("Недопустимое значение цвета в графической группе УГО")
    return name


def iter_primitives(root: ET.Element):
    stack = [(child, IDENTITY, {}, 1, False) for child in reversed(root)]
    identifiers = set()
    count = 0
    while stack:
        element, parent_matrix, inherited, depth, in_visual = stack.pop()
        count += 1
        if count > MAX_ELEMENTS or depth > MAX_DEPTH:
            raise unsupported(
                "Допустимо до 1000 элементов и 32 уровней вложенности SVG"
            )
        if in_visual:
            name = validate_visual_element(element)
            if name == "g":
                stack.extend(
                    (child, parent_matrix, {}, depth + 1, True)
                    for child in reversed(element)
                )
            continue
        name, values = validate_element(element)
        attrs = inherited | element.attrib
        if (identifier := attrs.get("id")) is not None:
            if identifier in identifiers:
                raise unsupported("ID элементов SVG должны быть уникальными")
            identifiers.add(identifier)
        matrix = parent_matrix
        if raw := attrs.get("transform"):
            matrix = multiply(parent_matrix, parse_transform(raw))
        elif "transform" in attrs:
            raise unsupported("Преобразование SVG не должно быть пустым")
        if name == "g":
            child_visual = attrs.get("data-ugo-visual") == "true"
            style = {key: attrs[key] for key in INHERITED_STYLE if key in attrs}
            stack.extend(
                (child, matrix, style, depth + 1, child_visual)
                for child in reversed(element)
            )
        else:
            yield element, name, values, attrs, matrix


def read_edge(
    identifier: str,
    attrs: dict[str, str],
    route: tuple[Point, ...],
    nodes: dict[str, Node],
    artifact_id: UUID,
) -> Edge:
    points = route[0], route[-1]
    link_evidence = [evidence(artifact_id, identifier, point_bounds(route))]
    source_node = nodes.get(attrs.get("data-from"))
    target_node = nodes.get(attrs.get("data-to"))
    stroke_width = number(attrs["stroke-width"]) if "stroke-width" in attrs else None
    line_style = (
        DASHARRAY_TO_STYLE[attrs["stroke-dasharray"]]
        if "stroke-dasharray" in attrs
        else None
    )
    if attrs["data-role"] == "process-flow":
        source_port = attrs.get("data-from-port", "out")
        target_port = attrs.get("data-to-port", "in")
        return Edge(
            id=identifier,
            kind="process_flow",
            source=endpoint(source_node, source_port, points[0]),
            to=endpoint(target_node, target_port, points[1]),
            direction=attrs.get("data-direction", "forward"),
            points=points,
            route=route if len(route) > 2 else None,
            stroke_width=stroke_width,
            line_style=line_style,
            evidence=link_evidence,
        )

    explicit_ports = "data-from-port" in attrs or "data-to-port" in attrs
    if not explicit_ports:
        if source_node and source_node.kind not in {"column", "vessel", "pump"}:
            source_node = None
        if target_node and target_node.kind not in {
            "level_indicator",
            "pressure_indicator",
        }:
            target_node = None
    source_port = attrs.get("data-from-port") or (
        attachment_port(source_node.kind) if source_node else ""
    )
    target_port = attrs.get("data-to-port") or (
        attachment_port(target_node.kind) if target_node else ""
    )
    forward = (
        endpoint(source_node, source_port, points[0]),
        endpoint(target_node, target_port, points[1]),
    )
    reverse = (
        endpoint(source_node, source_port, points[1]),
        endpoint(target_node, target_port, points[0]),
    )
    ordered_route = route
    if sum(map(bool, reverse)) > sum(map(bool, forward)):
        forward = reverse
        points = (points[1], points[0])
        ordered_route = tuple(reversed(route))
    return Edge(
        id=identifier,
        source=forward[0],
        to=forward[1],
        direction=attrs.get("data-direction", "none"),
        points=points,
        route=ordered_route if len(ordered_route) > 2 else None,
        stroke_width=stroke_width,
        line_style=line_style,
        evidence=link_evidence,
    )


def covers_viewport(
    values: tuple[float, ...], matrix: Matrix, viewport: Bounds
) -> bool:
    _, b, c, _, _, _ = matrix
    if b or c:
        return False
    _, (left, top, width, height) = shape_bounds("rect", values, matrix)
    x, y, viewport_width, viewport_height = viewport
    return (
        left <= x
        and top <= y
        and left + width >= x + viewport_width
        and top + height >= y + viewport_height
    )


def observe_svg(data: bytes, artifact_id: UUID) -> Scene:
    root, viewport = parse_root(data)
    nodes: dict[str, Node] = {}
    labels = {}
    links = []
    navigation_main = None
    for element, name, values, attrs, matrix in iter_primitives(root):
        identifier = attrs.get("id")
        if (
            name == "rect"
            and attrs.get("fill", "black") != "none"
            and covers_viewport(values, matrix, viewport)
        ):
            nodes.clear()
            labels.clear()
            links.clear()
            navigation_main = None
        if (
            name in {"rect", "circle"}
            and "data-role" in attrs
            and (
                visible(attrs)
                or "data-component-id" in attrs
                or "data-ports" in attrs
            )
        ):
            node = read_node(name, values, attrs, matrix, artifact_id)
            if on_canvas(node.rendered_bounds[:2], viewport) and on_canvas(
                (
                    node.rendered_bounds[0] + node.rendered_bounds[2],
                    node.rendered_bounds[1] + node.rendered_bounds[3],
                ),
                viewport,
            ):
                nodes[node.id] = node
        elif name == "text" and visible(attrs):
            tag = (element.text or "").strip()
            anchor = transformed(values, matrix)
            if not tag or not on_canvas(anchor, viewport):
                continue
            if attrs.get("data-role") == "navigation-main" and tag == "Основная часть":
                navigation_main = evidence(
                    artifact_id, identifier, (*anchor, 0, 0)
                ).model_copy(update={"reason": "Измерена позиция якоря подписи зоны"})
            if target := attrs.get("data-for"):
                if target in labels or len(tag) > 200:
                    raise unsupported("Ожидается одна короткая подпись на объект")
                labels[target] = (tag, identifier, attrs.get("font-family"), anchor)
        elif name in {"line", "polyline"} and "data-role" in attrs:
            if (
                attrs["data-role"] not in {"attachment", "process-flow"}
                or identifier is None
            ):
                raise unsupported("Ожидалась линия привязки или потока с ID")
            if visible({"stroke": attrs.get("stroke", "none")}, default_fill="none"):
                route = tuple(
                    transformed((x, y), matrix)
                    for x, y in zip(values[::2], values[1::2], strict=True)
                )
                if route[0] != route[-1]:
                    links.append((identifier, attrs, route))

    for node_id, (tag, label_id, font, anchor) in labels.items():
        if node := nodes.get(node_id):
            node.tag_raw = tag
            node.label_font_family = font
            node.label_position = anchor
            node.evidence.append(
                evidence(artifact_id, label_id, None).model_copy(
                    update={"reason": "Рамка текста не измерялась"}
                )
            )

    return Scene(
        viewport=viewport,
        scope=Scope(frame_complete=root.get("data-frame-complete") == "true"),
        nodes=list(nodes.values()),
        edges=[
            read_edge(identifier, attrs, route, nodes, artifact_id)
            for identifier, attrs, route in links
        ],
        navigation_main=navigation_main,
    )
