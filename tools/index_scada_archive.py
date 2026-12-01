"""Build a local SCADA screen index from the PNGs and Word catalogs in a ZIP."""

import argparse
import json
import posixpath
import re
from collections import defaultdict
from collections.abc import Iterator
from hashlib import file_digest
from io import BytesIO
from pathlib import Path, PurePosixPath
from typing import NamedTuple
from xml.etree.ElementTree import Element
from zipfile import ZipFile

from defusedxml import ElementTree

WORD = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
BLIP = "{http://schemas.openxmlformats.org/drawingml/2006/main}blip"
VML_IMAGE = "{urn:schemas-microsoft-com:vml}imagedata"
VML_TITLE = "{urn:schemas-microsoft-com:office:office}title"
FIGURE = re.compile(r"((?:Рисунок|Drawing)\s+\d+)\s*[-–—]\s*(.+)", re.IGNORECASE)
SCREEN_CODE = r"\+?(?:[A-Z]{2,3}\d{4}|\d{3}[A-Z]{3,5}\d{5}|OV\d{4})"
CODE_FIRST = re.compile(rf"^({SCREEN_CODE})(?:[. ]+|\s*[-–—]\s*)(.+)$")
CODE_LAST = re.compile(rf"^(.+?)\s*[.]\s*({SCREEN_CODE})[.]?$")


class Caption(NamedTuple):
    figure: str
    title: str
    code: str | None


class Picture(NamedTuple):
    relationship: str
    title: str


def _outer_paragraphs(node: Element) -> Iterator[Element]:
    # Text boxes may contain paragraphs of their own, such as a FAT watermark.
    if node.tag == WORD + "p":
        yield node
        return
    for child in node:
        yield from _outer_paragraphs(child)


def _paragraph_elements(node: Element) -> Iterator[Element]:
    for child in node:
        if child.tag in {WORD + "t", VML_IMAGE, BLIP}:
            yield child
        elif child.tag != WORD + "p":
            yield from _paragraph_elements(child)


def _caption(text: str) -> Caption | None:
    match = FIGURE.fullmatch(text)
    if not match:
        return None
    figure, title = match.groups()
    code = None
    prefix = CODE_FIRST.fullmatch(title)
    suffix = CODE_LAST.fullmatch(title)
    if prefix:
        code, title = prefix.groups()
    elif suffix:
        title, code = suffix.groups()
    return Caption(
        " ".join(figure.split()),
        title.strip().replace(" – ", " - ").replace(" — ", " - "),
        code.lstrip("+") if code else None,
    )


def _captioned_pictures(root: Element) -> Iterator[tuple[Caption, Picture]]:
    pending = None
    for paragraph in _outer_paragraphs(root):
        pictures = {}
        text_runs = {}
        for index, node in enumerate(_paragraph_elements(paragraph)):
            if node.tag == WORD + "t":
                text_runs[index] = node.text or ""
            if node.tag == VML_IMAGE:
                pictures[index] = Picture(node.get(REL + "id", ""), node.get(VML_TITLE, ""))
            elif node.tag == BLIP:
                pictures[index] = Picture(node.get(REL + "embed", ""), "")
        text = "".join(text_runs.values()).strip()
        unique_pictures = set(pictures.values())
        picture = next(iter(unique_pictures)) if len(unique_pictures) == 1 else None
        if pictures and not text:
            pending = picture
            continue
        if text:
            caption = _caption(text)
            if pictures and max(pictures) < min(text_runs):
                pending = picture
            elif pictures and max(text_runs) >= min(pictures):
                # Interleaved text and pictures do not give clear figure ordering.
                pending = None
            if pending and pending.relationship and caption and caption.title:
                yield caption, pending
            pending = picture if pictures and max(text_runs) < min(pictures) else None


def _screen_code(path: PurePosixPath) -> str:
    stem = path.stem.lstrip("+")
    if path.parent.name in {"RUS", "ENG"}:
        stem = stem.removesuffix(path.parent.name).removesuffix("_")
    return stem


def _catalog_matches(
    document: ZipFile,
    screens: dict[PurePosixPath, str],
) -> Iterator[tuple[PurePosixPath, Caption, str]]:
    relationships = ElementTree.fromstring(document.read("word/_rels/document.xml.rels"))
    media_members = set(document.namelist())
    media = {}
    for relationship in relationships:
        if relationship.get("TargetMode") == "External":
            continue
        target = relationship.get("Target", "")
        part = posixpath.normpath(posixpath.join("word", target)).lstrip("/")
        if part.startswith("word/media/") and part in media_members:
            media[relationship.get("Id")] = part

    by_digest = defaultdict(list)
    by_code = defaultdict(list)
    for path, digest in screens.items():
        by_digest[digest].append(path)
        by_code[_screen_code(path)].append(path)

    root = ElementTree.fromstring(document.read("word/document.xml"))
    digests = {}
    for caption, picture in _captioned_pictures(root):
        part = media.get(picture.relationship)
        if part is None:
            continue
        if part not in digests:
            with document.open(part) as image:
                digests[part] = file_digest(image, "sha256").hexdigest()

        exact = by_digest.get(digests[part], [])
        if exact:
            candidates = [
                path for path in exact
                if caption.code is None or _screen_code(path) == caption.code
            ]
            if len(candidates) == 1:
                path = candidates[0]
                language = path.parent.name
                if ((language != "ENG" or caption.figure.lower().startswith("drawing "))
                        and (language != "RUS" or caption.figure.lower().startswith("рисунок "))):
                    yield path, caption, "bytes"
        elif caption.code and picture.title.strip().lstrip("+") == caption.code:
            candidates = by_code.get(caption.code, [])
            if len(candidates) == 1 and candidates[0].parent.name not in {"ENG", "RUS"}:
                yield candidates[0], caption, "identifier"


def build_index(path: Path) -> dict:
    screens = {}
    matches = defaultdict(set)
    with ZipFile(path) as archive:
        catalogs = []
        for member in archive.infolist():
            if member.is_dir():
                continue
            member_path = PurePosixPath(member.filename)
            if member_path.suffix.lower() == ".png":
                if member_path in screens:
                    raise ValueError(f"Duplicate screen path: {member_path}")
                with archive.open(member) as image:
                    screens[member_path] = file_digest(image, "sha256").hexdigest()
            elif member_path.name.lower() == "asutp.docx":
                catalogs.append((member_path, member))

        for catalog_path, member in catalogs:
            catalog_screens = {
                path: digest for path, digest in screens.items()
                if path.is_relative_to(catalog_path.parent)
            }
            if catalog_screens:
                with ZipFile(BytesIO(archive.read(member))) as document:
                    for screen, caption, method in _catalog_matches(document, catalog_screens):
                        matches[screen].add((caption.title, caption.figure, method, str(catalog_path)))

    entries = []
    for screen, digest in sorted(screens.items(), key=lambda item: str(item[0])):
        evidence = matches[screen]
        captions = {(title, figure, catalog) for title, figure, _, catalog in evidence}
        title, figure, catalog = next(iter(captions)) if len(captions) == 1 else (None, None, None)
        method = None
        if title:
            method = "bytes" if (title, figure, "bytes", catalog) in evidence else "identifier"
        entries.append({
            "sha256": digest,
            "path": str(screen),
            "title": title,
            "figure": figure,
            "match": method,
            "catalog_path": catalog,
        })
    return {"schema_version": 1, "screens": entries}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.archive.resolve() == args.output.resolve():
        parser.error("output must be a different file from the input archive")
    index = build_index(args.archive)
    args.output.write_text(json.dumps(index, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
