import json
from os import getenv
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, Field, StringConstraints


class ScreenRecord(BaseModel):
    sha256: Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
    path: Annotated[str, StringConstraints(min_length=1, max_length=512)]
    title: Annotated[str, StringConstraints(max_length=400)] | None = None
    figure: Annotated[str, StringConstraints(max_length=80)] | None = None
    match: Literal["bytes", "identifier"] | None = None
    catalog_path: Annotated[str, StringConstraints(max_length=512)] | None = None

    def description(self) -> str:
        title = f"Экран «{self.title}». " if self.title else ""
        if self.match and self.catalog_path:
            figure = f", {self.figure}" if self.figure else ""
            return f"{title}Источник описания: {self.catalog_path}{figure}. Лист архива: {self.path}."
        return f"Лист архива: {self.path}. Подпись в ASUTP.docx для этого листа не подтверждена."


class ArchiveManifest(BaseModel):
    schema_version: Literal[1]
    screens: list[ScreenRecord] = Field(max_length=10_000)


def load_archive_context() -> tuple[dict[str, ScreenRecord], frozenset[str]]:
    configured = getenv("CASE8_SCADA_INDEX")
    if not configured:
        return {}, frozenset()
    path = Path(configured)
    with path.open("rb") as source:
        raw = source.read(5_000_001)
    if len(raw) > 5_000_000:
        raise ValueError("Локальный индекс экранов превышает 5 МБ")
    manifest = ArchiveManifest.model_validate(json.loads(raw))
    unique: dict[str, ScreenRecord] = {}
    ambiguous: set[str] = set()
    for screen in manifest.screens:
        if screen.sha256 in unique:
            ambiguous.add(screen.sha256)
        unique[screen.sha256] = screen
    return {digest: screen for digest, screen in unique.items() if digest not in ambiguous}, frozenset(unique)


SCADA_SCOPE = (
    "ASUTP.docx описывает экраны установки. Для проектирования интерфейсов АСУ ТП применяют семейство ISA-101, "
    "для обозначений КИП существует ANSI/ISA-5.1. Применимость этих стандартов к листу требует подтверждения. "
    "В профиле кейса порог высоты корпуса к ширине ≥3:1 указан на слайде №8, стр. 12, п. 1."
)
