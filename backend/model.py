import base64
import json
import logging
import os
import re
from dataclasses import dataclass, field
from http.client import HTTPException
from time import monotonic
from typing import Annotated, Literal, TypeVar
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from pydantic import BaseModel, ConfigDict, Field

from .contracts import Kind, Tag
from .errors import ApiError

YANDEX_RESPONSES_URL = "https://ai.api.cloud.yandex.net/v1/responses"
YANDEX_MODEL = "qwen3.6-35b-a3b"
MAX_RESPONSE_BYTES = 256 * 1024
MODEL_TIMEOUT = 20
Result = TypeVar("Result", bound=BaseModel)
log = logging.getLogger(__name__)


@dataclass(frozen=True)
class ModelSettings:
    provider: Literal["demo_parser", "yandex"] = "demo_parser"
    folder_id: str = ""
    api_key: str = field(default="", repr=False)
    allow_real_png: bool = False

    def __post_init__(self):
        if self.provider not in {"demo_parser", "yandex"}:
            raise ValueError("CASE8_MODEL_PROVIDER: допустимы demo_parser и yandex")

    @property
    def real_png_allowed(self) -> bool:
        return self.allow_real_png and self.provider == "demo_parser"

    @property
    def available(self) -> bool:
        return self.provider == "demo_parser" or bool(
            re.fullmatch(r"[A-Za-z0-9_-]+", self.folder_id)
            and self.api_key
            and all(33 <= ord(char) <= 126 for char in self.api_key)
        )

    @property
    def model_name(self) -> str | None:
        return YANDEX_MODEL if self.provider == "yandex" else None

    @classmethod
    def from_env(cls) -> "ModelSettings":
        provider = os.environ.get("CASE8_MODEL_PROVIDER", "demo_parser").strip()
        if provider != "yandex":
            return cls(
                provider=provider,
                allow_real_png=os.environ.get("CASE8_ALLOW_REAL_PNG") == "1",
            )
        return cls(
            provider=provider,
            folder_id=os.environ.get("YANDEX_FOLDER_ID", "").strip(),
            api_key=os.environ.get("YANDEX_API_KEY", "").strip(),
        )


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


urlopen = build_opener(NoRedirect()).open


def infer_structured(
    settings: ModelSettings,
    instructions: str,
    content: list[dict[str, str]],
    result_type: type[Result],
) -> Result:
    if settings.provider != "yandex":
        raise ValueError("Облачный вызов требует провайдер yandex")
    if not settings.available:
        raise ApiError(
            503,
            "model_not_configured",
            "Для Yandex AI Studio не настроены учётные данные",
        )
    payload = {
        "model": f"gpt://{settings.folder_id}/{YANDEX_MODEL}",
        "instructions": instructions,
        "input": [{"role": "user", "content": content}],
        "store": False,
        "reasoning": {"effort": "none"},
        "max_output_tokens": 4096,
        "text": {
            "format": {
                "type": "json_schema",
                "name": result_type.__name__,
                "strict": True,
                "schema": result_type.model_json_schema(),
            }
        },
    }

    for attempt in range(2):
        try:
            return request_model(settings, payload, result_type)
        except ApiError as exc:
            retry = exc.code in {
                "model_rate_limited",
                "model_unavailable",
                "invalid_model_output",
                "unsupported_model_schema",
            }
            if attempt or not retry:
                raise
            if exc.code in {"invalid_model_output", "unsupported_model_schema"}:
                schema = json.dumps(result_type.model_json_schema(), ensure_ascii=False)
                payload["instructions"] = (
                    f"{instructions}\nВерни только JSON по схеме: {schema}"
                )
                payload["text"] = {"format": {"type": "json_object"}}
    raise AssertionError("Model retry loop terminated unexpectedly")


def request_model(
    settings: ModelSettings, payload: dict, result_type: type[Result]
) -> Result:
    request = Request(
        YANDEX_RESPONSES_URL,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={
            "Authorization": f"Api-Key {settings.api_key}",
            "X-Folder-Id": settings.folder_id,
            "Content-Type": "application/json",
            "X-Data-Logging-Enabled": "false",
        },
        method="POST",
    )
    started = monotonic()
    try:
        with urlopen(request, timeout=MODEL_TIMEOUT) as response:
            raw = response.read(MAX_RESPONSE_BYTES + 1)
    except HTTPError as exc:
        exc.close()
        if exc.code == 429:
            raise ApiError(
                503,
                "model_rate_limited",
                "Yandex AI Studio сообщила о превышении лимита",
            ) from None
        if exc.code == 400:
            raise ApiError(
                502,
                "unsupported_model_schema",
                "Yandex AI Studio отклонила формат запроса",
            ) from None
        if 500 <= exc.code <= 599:
            raise ApiError(
                502, "model_unavailable", "Yandex AI Studio временно недоступна"
            ) from None
        raise ApiError(
            502, "model_rejected", "Yandex AI Studio отклонила запрос"
        ) from None
    except (OSError, HTTPException):
        raise ApiError(
            502, "model_unavailable", "Yandex AI Studio недоступна"
        ) from None
    try:
        if len(raw) > MAX_RESPONSE_BYTES:
            raise ValueError
        result = json.loads(raw)
        if result["status"] != "completed":
            raise ValueError
        messages = [
            part["text"]
            for item in result["output"]
            if item["type"] == "message" and item["role"] == "assistant"
            for part in item["content"]
            if part["type"] == "output_text"
        ]
        if len(messages) != 1:
            raise ValueError
        output = result_type.model_validate_json(messages[0])
        usage = result.get("usage")
        tokens = usage.get("total_tokens") if isinstance(usage, dict) else None
        log.info(
            "Yandex AI Studio model=%s operation=%s prompt_version=1 elapsed_ms=%d total_tokens=%s",
            YANDEX_MODEL,
            result_type.__name__,
            round((monotonic() - started) * 1000),
            tokens if type(tokens) is int else None,
        )
        return output
    except (KeyError, TypeError, ValueError):
        raise ApiError(
            502, "invalid_model_output", "Модель вернула ответ вне схемы задания"
        ) from None


Pixel = Annotated[int, Field(strict=True, ge=0)]
PixelSize = Annotated[int, Field(strict=True, gt=0)]


class RasterObservation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Kind
    tag: Tag | None
    bbox: tuple[Pixel, Pixel, PixelSize, PixelSize]


class RasterPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    observations: list[RasterObservation] = Field(max_length=20)


IMAGE_INSTRUCTIONS = (
    "Найди видимые условные изображения оборудования на учебной мнемосхеме. "
    "Допустимые типы: column, vessel, pump, level_indicator, pressure_indicator. "
    "Не угадывай незнакомые формы. Для неразборчивой или отсутствующей подписи верни null. "
    "bbox содержит четыре целых числа: x, y, ширина и высота, в пикселях исходного "
    "изображения от левого верхнего угла. Ограничь рамку корпусом одного объекта. "
    "Не выводи связи, нормативные проверки или размеры в реальных единицах."
)


def infer_image(
    settings: ModelSettings,
    data: bytes,
    media_type: str,
    width: int,
    height: int,
    *,
    context: str | None = None,
) -> list[RasterObservation]:
    if media_type not in {"image/png", "image/jpeg"} or width <= 0 or height <= 0:
        raise ApiError(422, "invalid_model_image", "Для анализа нужен PNG или JPEG")
    encoded = base64.b64encode(data).decode("ascii")
    description = f"Размер изображения: {width} на {height} пикселей."
    if context:
        description += f"\nСправочное пояснение инженера: {context}"
    content = [
        {
            "type": "input_text",
            "text": description,
        },
        {
            "type": "input_image",
            "image_url": f"data:{media_type};base64,{encoded}",
            "detail": "auto",
        },
    ]
    result = infer_structured(settings, IMAGE_INSTRUCTIONS, content, RasterPayload)
    if any(
        x + w > width or y + h > height
        for x, y, w, h in (item.bbox for item in result.observations)
    ):
        raise ApiError(
            502, "invalid_model_output", "Рамка объекта выходила за пределы изображения"
        )
    return result.observations
