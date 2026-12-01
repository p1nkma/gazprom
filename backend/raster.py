from collections.abc import Iterator, Sequence
from io import BytesIO
from itertools import groupby, islice
from math import ceil, floor, isfinite
from os import environ
from pathlib import Path
from struct import error as StructError
from uuid import UUID

from PIL import Image, ImageChops, ImageColor, ImageDraw

from .audit import finish_report, make_finding
from .contracts import (
    AuditMode,
    AuditReport,
    Bounds,
    Evidence,
    Finding,
    Intent,
    IntentFlow,
    Node,
    RasterRegion,
    Scene,
    SourceRef,
    Status,
    TextObservation,
    Version,
)
from .errors import ApiError
from .model import RasterObservation
from .profile import CATALOG, MIN_COLUMN_RATIO

IMAGE_FORMATS = {"image/png": "PNG", "image/jpeg": "JPEG"}
MAX_IMAGE_BYTES = 10 * 1024 * 1024
MAX_IMAGE_PIXELS = 16_000_000
OCR_MIN_CONFIDENCE = 0.85
OCR_CANDIDATE_LIMIT = 256


def raster_evidence(
    artifact_id: UUID,
    bbox: Bounds | None,
    reason: str,
    confidence: float | None = None,
) -> Evidence:
    return Evidence(
        artifact_id=artifact_id,
        coordinate_space="raster_pixels",
        svg_element_id=None,
        bbox=bbox,
        reason=reason,
        confidence=confidence,
    )


def decode_image(data: bytes, media_type: str) -> Image.Image:
    image_format = IMAGE_FORMATS.get(media_type)
    if image_format is None:
        raise ApiError(415, "unsupported_media_type", "Ожидался PNG или JPEG")
    if len(data) > MAX_IMAGE_BYTES:
        raise ApiError(
            413, "file_too_large", "PNG или JPEG должен занимать не более 10 МиБ"
        )
    try:
        with Image.open(BytesIO(data), formats=[image_format]) as image:
            width, height = image.size
            if width * height > MAX_IMAGE_PIXELS:
                raise ApiError(
                    413, "image_too_large", "Допустимо не более 16 мегапикселей"
                )
            if getattr(image, "n_frames", 1) != 1:
                raise ApiError(400, "invalid_raster", "Ожидался один статичный кадр")
            image.verify()
        with Image.open(BytesIO(data), formats=[image_format]) as image:
            image.load()
            if "A" in image.getbands() or "transparency" in image.info:
                rgba = image.convert("RGBA")
                return Image.alpha_composite(
                    Image.new("RGBA", image.size, "white"), rgba
                ).convert("RGB")
            return image.convert("RGB")
    except Image.DecompressionBombError as exc:
        raise ApiError(
            413, "image_too_large", "Допустимо не более 16 мегапикселей"
        ) from exc
    except (OSError, SyntaxError, ValueError, StructError) as exc:
        raise ApiError(
            400,
            "invalid_raster",
            "Содержимое не является корректным PNG или JPEG заявленного типа",
        ) from exc


def active_spans(projection: list[int]) -> Iterator[tuple[int, int]]:
    start = 0
    for active, group in groupby(projection):
        end = start + sum(1 for _ in group)
        if active:
            yield start, end
        start = end


def detect_columns(
    image: Image.Image, artifact_id: UUID, media_type: str
) -> list[Node]:
    template = CATALOG["column"]
    fill = ImageColor.getrgb(template.fill)
    tolerance = 6 if media_type == "image/jpeg" else 0
    delta = ImageChops.difference(image, Image.new("RGB", image.size, fill))
    red, green, blue = delta.split()
    table = [255 if value <= tolerance else 0 for value in range(256)]
    mask = ImageChops.lighter(ImageChops.lighter(red, green), blue).point(table)
    if mask.getbbox() is None:
        return []

    columns = []
    x_projection, _ = mask.getprojection()
    for x0, x1 in islice(active_spans(x_projection), 256):
        if x1 - x0 < 16 or x0 <= 1 or x1 >= image.width - 1:
            continue
        band = mask.crop((x0, 0, x1, image.height))
        _, y_projection = band.getprojection()
        for y0, y1 in islice(active_spans(y_projection), 256):
            if y1 - y0 < 16 or y0 <= 1 or y1 >= image.height - 1:
                continue
            region = band.crop((0, y0, band.width, y1))
            left, top, right, bottom = region.getbbox()
            width, height = right - left, bottom - top
            if width < 16 or height <= width:
                continue
            region = region.crop((left, top, right, bottom))
            edges = (
                region.crop((0, 0, width, 1)),
                region.crop((0, height - 1, width, height)),
                region.crop((0, 0, 1, height)),
                region.crop((width - 1, 0, width, height)),
            )
            if region.histogram()[255] < width * height * 0.85 or any(
                edge.histogram()[255] < edge.width * edge.height * 0.8 for edge in edges
            ):
                continue
            bounds = x0 + left, y0 + top, width, height
            columns.append(
                Node(
                    id=f"raster-column-{len(columns) + 1}",
                    kind="column",
                    ugo_id=template.ugo_id,
                    tag_raw=None,
                    body_bounds=bounds,
                    rendered_bounds=bounds,
                    ports=[],
                    evidence=[
                        raster_evidence(
                            artifact_id,
                            bounds,
                            "Рамка вертикальной области заливки учебного шаблона колонны",
                        )
                    ],
                )
            )
            if len(columns) == 64:
                return columns
    return columns


def validate_ocr_region(region: RasterRegion, width: float, height: float) -> None:
    x, y, region_width, region_height = region
    if x + region_width > width or y + region_height > height:
        raise ApiError(
            400,
            "ocr_region_out_of_bounds",
            "Область OCR должна целиком находиться в пределах исходного PNG",
        )


def read_text(
    image: Image.Image, artifact_id: UUID
) -> tuple[list[TextObservation], bool]:
    directory = environ.get("CASE8_TESSDATA_DIR")
    if not directory:
        return [], False
    path = Path(directory).resolve()
    languages = [
        lang for lang in ("eng", "rus") if (path / f"{lang}.traineddata").is_file()
    ]
    if not languages:
        return [], False
    try:
        from tesserocr import PSM, RIL, PyTessBaseAPI, iterate_level
    except ImportError:
        return [], False

    sample = image.copy()
    sample.thumbnail((3000, 3000))
    scale_x, scale_y = image.width / sample.width, image.height / sample.height
    results = []
    try:
        with PyTessBaseAPI(
            path=f"{path}/", lang="+".join(languages), psm=PSM.SPARSE_TEXT
        ) as api:
            api.SetImage(sample)
            api.Recognize()
            iterator = api.GetIterator()
            if iterator is None:
                return results, False
            words = iterate_level(iterator, RIL.WORD)
            for index, word in enumerate(islice(words, OCR_CANDIDATE_LIMIT + 1)):
                if index == OCR_CANDIDATE_LIMIT:
                    return results, True
                if not (bbox := word.BoundingBox(RIL.WORD)):
                    continue
                text = (word.GetUTF8Text(RIL.WORD) or "").strip()
                confidence = word.Confidence(RIL.WORD) / 100
                x0, y0, x1, y1 = bbox
                if (
                    not text
                    or len(text) > 200
                    or not isfinite(confidence)
                    or not (
                        0 <= x0 < x1 <= sample.width and 0 <= y0 < y1 <= sample.height
                    )
                ):
                    continue
                left, top = floor(x0 * scale_x), floor(y0 * scale_y)
                right = min(image.width, ceil(x1 * scale_x))
                bottom = min(image.height, ceil(y1 * scale_y))
                results.append(
                    TextObservation(
                        text=text,
                        evidence=raster_evidence(
                            artifact_id,
                            (left, top, right - left, bottom - top),
                            "Слово, прочитанное локальным OCR",
                            min(1, max(0, confidence)),
                        ),
                    )
                )
    except (OSError, RuntimeError, ValueError):
        return results, False
    return results, False


def load_raster(
    data: bytes,
    media_type: str,
    artifact_id: UUID,
    *,
    synthetic: bool = True,
    recognize_text: bool = True,
    ocr_region: RasterRegion | None = None,
) -> Scene:
    image = decode_image(data, media_type)
    sample = image
    if ocr_region is not None:
        validate_ocr_region(ocr_region, image.width, image.height)
        x, y, width, height = ocr_region
        sample = image.crop((x, y, x + width, y + height))
    words, truncated = read_text(sample, artifact_id) if recognize_text else ([], False)
    if ocr_region is not None:
        for word in words:
            if word.evidence.bbox is not None:
                left, top, width, height = word.evidence.bbox
                word.evidence.bbox = (x + left, y + top, width, height)
    return Scene(
        viewport=(0, 0, image.width, image.height),
        nodes=detect_columns(image, artifact_id, media_type) if synthetic else [],
        edges=[],
        text_observations=words,
        ocr_truncated=truncated,
    )


def apply_model_observations(
    scene: Scene,
    observations: Sequence[RasterObservation],
    artifact_id: UUID,
) -> Scene:
    candidates = [
        Node(
            id=f"raster-model-{index}",
            kind=item.kind,
            ugo_id=None,
            tag_raw=item.tag,
            body_bounds=None,
            rendered_bounds=item.bbox,
            ports=[],
            evidence=[
                raster_evidence(
                    artifact_id,
                    item.bbox,
                    "Кандидат по визуальной модели, требуется независимое подтверждение",
                )
            ],
        )
        for index, item in enumerate(observations, 1)
    ]
    return scene.model_copy(update={"raster_candidates": candidates})


HMI_COLUMN_GRAY = 160
HMI_COLUMN_SEARCH_MARGIN = 20


def hmi_column_mask(image: Image.Image) -> Image.Image:
    red, green, blue = image.split()
    table = [255 if value == HMI_COLUMN_GRAY else 0 for value in range(256)]
    return ImageChops.darker(ImageChops.darker(red.point(table), green.point(table)), blue.point(table))


def measure_rounded_column(image: Image.Image, candidate: Bounds) -> Bounds | None:
    x, y, width, height = map(int, candidate)
    margin = HMI_COLUMN_SEARCH_MARGIN
    left, top = max(0, x - margin), max(0, y - margin)
    right = min(image.width, x + width + margin)
    bottom = min(image.height, y + height + margin)
    crop = image.crop((left, top, right, bottom))
    mask = hmi_column_mask(crop)
    box = mask.getbbox()
    if box is None:
        return None
    l, t, r, b = box
    measured_w, measured_h = r - l, b - t
    if (
        l == 0 or t == 0 or r == crop.width or b == crop.height
        or measured_w < 16 or measured_h <= measured_w
    ):
        return None
    body = mask.crop(box)
    middle = measured_h // 2
    cross_section = body.crop((0, middle, measured_w, middle + 1)).getbbox()
    if cross_section is None:
        return None
    ImageDraw.floodfill(body, (cross_section[0], middle), 128)
    body = body.point([255 if value == 128 else 0 for value in range(256)])
    if body.getbbox() != (0, 0, measured_w, measured_h):
        return None
    if body.histogram()[255] < measured_w * measured_h * 0.6:
        return None
    cap_step = max(1, measured_w // 16)
    for end, direction in ((0, 1), (measured_h - 1, -1)):
        rows = [end + offset * direction for offset in (0, cap_step, 2 * cap_step)]
        tip, shoulder, interior = [
            body.crop((0, row, measured_w, row + 1)).histogram()[255]
            for row in rows
        ]
        if not measured_w * 0.15 <= tip <= measured_w * 0.85 or not tip < shoulder < interior:
            return None
    for edge_x in (0, measured_w - 1):
        if body.crop((edge_x, 0, edge_x + 1, measured_h)).histogram()[255] < measured_h * 0.55:
            return None
    l, t, r, b = l + left, t + top, r + left, b + top
    overlap = max(0, min(r, x + width) - max(l, x)) * max(0, min(b, y + height) - max(t, y))
    union = measured_w * measured_h + width * height - overlap
    if overlap < 0.6 * union:
        return None
    return l, t, measured_w, measured_h


def find_unique_rounded_column(image: Image.Image) -> Bounds | None:
    mask = hmi_column_mask(image)
    x_projection, _ = mask.getprojection()
    found = []
    checked = 0
    for x0, x1 in active_spans(x_projection):
        if x1 - x0 < 16:
            continue
        band = mask.crop((x0, 0, x1, image.height))
        _, y_projection = band.getprojection()
        for y0, y1 in active_spans(y_projection):
            if y1 - y0 <= x1 - x0:
                continue
            checked += 1
            if checked > 16:
                return None
            if bounds := measure_rounded_column(image, (x0, y0, x1 - x0, y1 - y0)):
                found.append(bounds)
                if len(found) > 1:
                    return None
    return found[0] if found else None


def confirm_rounded_columns(scene: Scene, image: Image.Image, artifact_id: UUID) -> Scene:
    confirmed = list(scene.nodes)
    seen = {node.body_bounds for node in confirmed}
    candidates = [candidate for candidate in scene.raster_candidates if candidate.kind == "column"]
    for candidate in candidates:
        bounds = measure_rounded_column(image, candidate.rendered_bounds)
        reason = "Qwen предложила область. Проверка контура выполнена по пикселям."
        if bounds is None and len(candidates) == 1 and not seen:
            bounds = find_unique_rounded_column(image)
            reason = "Рамка Qwen не подтвердилась. Единственный подходящий корпус найден по пикселям."
        if bounds is None or bounds in seen:
            continue
        x, y, width, height = bounds
        words = [
            word for word in scene.text_observations
            if (word.evidence.confidence or 0) >= OCR_MIN_CONFIDENCE
            and word.evidence.bbox is not None
            and contains((x, y, width, height), word.evidence.bbox)
        ]
        tag = candidate.tag_raw
        tag_verified = tag is not None and any(
            word.text.casefold().replace("к", "k") == tag.casefold().replace("к", "k")
            for word in words
        )
        confirmed.append(candidate.model_copy(update={
            "body_bounds": bounds,
            "rendered_bounds": bounds,
            "tag_raw": tag if tag_verified else None,
            "evidence": [raster_evidence(artifact_id, bounds, reason)],
        }))
        seen.add(bounds)
    return scene.model_copy(update={"nodes": confirmed})


def check_ratio(
    node: Node, media_type: str, source: SourceRef, *, model_assisted: bool = False
) -> Finding:
    _, _, width, height = node.body_bounds
    error = 4 if media_type == "image/jpeg" else 2
    lower = (height - error) / (width + error)
    upper = (height + error) / (width - error)
    status: Status = "unknown"
    if upper < MIN_COLUMN_RATIO:
        status = "violation"
    elif lower >= MIN_COLUMN_RATIO:
        status = "pass"
    explanation = (
        "Интервал измерения пересекает порог 3,0. Нужны исходный SVG или более точный растр."
        if status == "unknown"
        else "Корпус измерен по области заливки. Погрешность измерения учтена в границах отношения."
    )
    if model_assisted and node.evidence and node.evidence[0].reason:
        explanation = f"{node.evidence[0].reason} {explanation}"
    return make_finding(
        "demo.column.min_ratio",
        status,
        [node.id],
        node.evidence,
        {
            "width": width,
            "height": height,
            "ratio": height / width,
            "ratio_lower": lower,
            "ratio_upper": upper,
            "dimension_uncertainty_px": error,
        },
        {"min_ratio": MIN_COLUMN_RATIO},
        explanation,
        source,
    )


def contains(outer: Bounds, inner: Bounds) -> bool:
    x, y, w, h = outer
    left, top, width, height = inner
    return x <= left <= left + width <= x + w and y <= top <= top + height <= y + h


def check_raster_intent(
    scene: Scene, intent: Intent, unknown: Evidence
) -> list[Finding]:
    findings = []
    for obj in intent.objects:
        tags = [item for item in scene.text_observations if item.text == obj.tag]
        accepted = [
            item
            for item in tags
            if (item.evidence.confidence or 0) >= OCR_MIN_CONFIDENCE
        ]
        associated = [
            node
            for node in scene.nodes
            if node.kind == obj.kind
            and any(
                item.evidence.bbox
                and contains(node.rendered_bounds, item.evidence.bbox)
                for item in accepted
            )
        ]
        confirmed = len(associated) == 1 and len(accepted) == 1
        location = associated[0].evidence if confirmed else [unknown]
        findings.append(
            make_finding(
                "demo.intent.object_present",
                "pass" if confirmed else "unknown",
                [obj.id],
                location,
                {"kind": obj.kind if confirmed else None},
                {"kind": obj.kind},
                "УГО подтверждено геометрией и единственным тегом внутри рамки."
                if confirmed
                else "По растровым данным нельзя однозначно установить тип и принадлежность тега.",
            )
        )
        findings.append(
            make_finding(
                "demo.intent.tag_present",
                "pass" if confirmed else "unknown",
                [obj.id],
                [item.evidence for item in tags] or [unknown],
                {"tag": obj.tag if tags else None},
                {"tag": obj.tag},
                "Тег прочитан внутри наблюдаемого УГО."
                if confirmed
                else "Растровый вход не подтверждает связь ожидаемого тега с УГО.",
            )
        )
    for link in intent.links:
        flow = isinstance(link, IntentFlow)
        source, target = (
            (link.from_id, link.to_id) if flow else (link.column_id, link.instrument_id)
        )
        findings.append(
            make_finding(
                "demo.intent.process_flow" if flow else "demo.intent.attachment",
                "unknown",
                [source, target],
                [unknown],
                {"attached": None},
                {"attached": True},
                "По растровым наблюдениям не установлена непрерывная трасса между требуемыми портами.",
            )
        )
    return findings


def build_raster_report(
    version: Version,
    scene: Scene,
    intent: Intent | None,
    ratio_source: SourceRef,
    *,
    mode: AuditMode | None = None,
    model_issue: str | None = None,
    synthetic: bool = True,
    ocr_region: RasterRegion | None = None,
) -> AuditReport:
    artifact = version.source_artifact
    unknown = raster_evidence(
        artifact.id,
        None,
        "Расположение или полнота растрового наблюдения не подтверждены",
    )
    candidate_ids = {candidate.id for candidate in scene.raster_candidates}
    findings = [
        check_ratio(node, artifact.media_type, ratio_source, model_assisted=node.id in candidate_ids)
        for node in scene.nodes
        if synthetic and node.body_bounds
    ]
    if not findings:
        findings.append(
            make_finding(
                "demo.column.min_ratio",
                "unknown",
                [],
                [unknown],
                {"ratio": None},
                {"min_ratio": MIN_COLUMN_RATIO},
                (
                    "На растровом кадре не удалось локализовать целый прямоугольный корпус учебного шаблона."
                    if synthetic
                    else "Для исходного PNG границы корпуса не подтверждены. Пропорция не измерена."
                ),
                ratio_source,
            )
        )
    findings.append(
        make_finding(
            "demo.frame.navigation_main",
            "unknown",
            [],
            [unknown],
            {"label": None},
            {"label": "Основная часть"},
            "Полнота растрового кадра не установлена. Отсутствие видимого перехода нельзя подтвердить.",
        )
    )
    for index, observation in enumerate(scene.text_observations, 1):
        confidence = observation.evidence.confidence
        good = (confidence or 0) >= OCR_MIN_CONFIDENCE
        findings.append(
            make_finding(
                "demo.raster.ocr_text",
                "pass" if good else "unknown",
                [f"ocr-{index}"],
                [observation.evidence],
                {"text": observation.text, "confidence": confidence},
                {"min_confidence": OCR_MIN_CONFIDENCE},
                "OCR прочитал текст в указанной области."
                if good
                else "OCR вернул предположение с недостаточной уверенностью.",
            )
        )
    if not scene.text_observations:
        findings.append(
            make_finding(
                "demo.raster.ocr_text",
                "unknown",
                [],
                [unknown],
                {"text": None},
                {"min_confidence": OCR_MIN_CONFIDENCE},
                "Локальный OCR недоступен или не прочитал текст в этом кадре.",
            )
        )
    if ocr_region is not None:
        findings.append(
            make_finding(
                "demo.raster.ocr_region",
                "unknown",
                [],
                [raster_evidence(artifact.id, ocr_region, "Границы области OCR")],
                {"scope": "region"},
                {"scope": "full_frame"},
                "Для OCR выбрана только эта область исходного PNG.",
            )
        )
    if scene.ocr_truncated:
        findings.append(
            make_finding(
                "demo.raster.ocr_limit",
                "unknown",
                [],
                [raster_evidence(artifact.id, ocr_region, "Область прохода OCR")],
                {
                    "truncated": True,
                    "candidate_limit": OCR_CANDIDATE_LIMIT,
                    "retained_words": len(scene.text_observations),
                },
                {"truncated": False},
                "OCR вернул больше кандидатов, чем позволяет лимит. Часть слов отсутствует в отчёте.",
            )
        )
    confirmed = {node.id: node for node in scene.nodes if node.body_bounds is not None}
    for candidate in scene.raster_candidates:
        verified = confirmed.get(candidate.id)
        if verified and (candidate.tag_raw is None or verified.tag_raw == candidate.tag_raw):
            continue
        findings.append(
            make_finding(
                "demo.raster.model_candidate",
                "unknown",
                [candidate.id],
                verified.evidence if verified else candidate.evidence,
                {"kind": candidate.kind, "tag": candidate.tag_raw},
                {"independent_confirmation": True},
                (
                    "Контур корпуса подтверждён. Позиционная метка Qwen требует проверки."
                    if verified
                    else "Визуальная модель предложила кандидата. Его тип, тег и геометрия требуют подтверждения."
                ),
            )
        )
    if model_issue:
        findings.append(
            make_finding(
                "demo.raster.model",
                "unknown",
                [],
                [unknown],
                {"observation_available": False},
                {"observation_available": True},
                model_issue,
            )
        )
    if intent is not None:
        findings.extend(check_raster_intent(scene, intent, unknown))
    return finish_report(version, intent, findings, mode=mode)
