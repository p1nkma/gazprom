from pathlib import Path
from unittest import TestCase
from uuid import uuid4
from xml.etree import ElementTree as ET

from backend.svg import NS, observe_svg

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures/audit/dense/unit-control.svg"


class SvgCoverTests(TestCase):
    def test_opaque_foreground_hides_previous_elements(self):
        root = ET.parse(FIXTURE).getroot()
        cover = ET.SubElement(
            root, f"{NS}g", {"transform": "translate(-1,-1)", "fill": "#fff"}
        )
        ET.SubElement(
            cover, f"{NS}rect", {"x": "0", "y": "0", "width": "1222", "height": "702"}
        )

        observed = observe_svg(ET.tostring(root, encoding="utf-8"), uuid4())

        self.assertEqual(observed.nodes, [])
        self.assertEqual(observed.edges, [])
        self.assertIsNone(observed.navigation_main)

    def test_background_and_unfilled_foreground_leave_elements_visible(self):
        root = ET.parse(FIXTURE).getroot()
        bounds = {"x": "0", "y": "0", "width": "1220", "height": "700"}
        root.insert(0, ET.Element(f"{NS}rect", bounds | {"fill": "#ffffff"}))
        ET.SubElement(root, f"{NS}rect", bounds | {"fill": "none"})

        original = observe_svg(FIXTURE.read_bytes(), uuid4())
        observed = observe_svg(ET.tostring(root, encoding="utf-8"), uuid4())

        self.assertEqual(
            [node.id for node in observed.nodes], [node.id for node in original.nodes]
        )
        self.assertEqual(
            [edge.id for edge in observed.edges], [edge.id for edge in original.edges]
        )
        self.assertIsNotNone(observed.navigation_main)
