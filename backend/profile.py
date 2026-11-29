from dataclasses import dataclass

from .contracts import Bounds, Port, SourceRef

CATALOG_VERSION = "demo-catalog-2"
RULESET_VERSION = "demo-rules-2"
MIN_COLUMN_RATIO = 3.0
VIEWPORT = (0, 0, 960, 600)
SLIDE_HREF = "/api/v1/sources/case-8-slide-12"
DEMO_SOURCE = SourceRef(kind="team_demo", document="Учебный профиль demo-1")


@dataclass(frozen=True)
class Template:
    ugo_id: str
    element: str
    role: str
    bounds: Bounds
    fill: str


CATALOG = {
    "column": Template(
        "edu.column.v1", "rect", "column-body", (110, 28, 40, 120), "#dedee2"
    ),
    "vessel": Template(
        "edu.vessel.v1", "rect", "vessel-body", (110, 48, 100, 80), "#e3eaf0"
    ),
    "pump": Template("edu.pump.v1", "circle", "pump", (110, 58, 60, 60), "#e0ebdf"),
    "level_indicator": Template(
        "edu.level-indicator.v1",
        "circle",
        "level-indicator",
        (200, 88, 60, 60),
        "#f3f3f5",
    ),
    "pressure_indicator": Template(
        "edu.pressure-indicator.v1",
        "circle",
        "pressure-indicator",
        (200, 88, 60, 60),
        "#f3f3f5",
    ),
}

PROCESS_KINDS = {"column", "vessel", "pump"}
INSTRUMENT_KINDS = {"level_indicator", "pressure_indicator"}


def ports_for(kind: str, bounds: Bounds) -> list[Port]:
    x, y, w, h = bounds
    if kind == "level_indicator":
        return [Port(id="signal", point=(x, y + h / 2))]
    if kind == "pressure_indicator":
        return [Port(id="attachment", point=(x, y + h / 2))]
    return [
        Port(id="level-tap", point=(x + w, y + h * 3 / 4))
        if kind == "column"
        else Port(id="attachment", point=(x + w / 2, y)),
        Port(id="in", point=(x, y + h / 2)),
        Port(id="out", point=(x + w, y + h / 2)),
    ]


def slide_source(available: bool) -> SourceRef:
    return SourceRef(
        kind="case_slide",
        document="Слайд кейса №8 «ИИ-ассистент проектирования и аудита мнемосхем АСУТП»",
        page=12,
        clause="1",
        href=SLIDE_HREF if available else None,
    )
