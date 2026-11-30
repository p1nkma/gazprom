from unittest import TestCase
from uuid import uuid4

from PIL import Image, ImageDraw

from backend.profile import CATALOG
from backend.raster import detect_columns


class RasterGeometryTests(TestCase):
    def test_horizontal_decoration_does_not_count_as_a_column(self):
        image = Image.new("RGB", (260, 160), "white")
        draw = ImageDraw.Draw(image)
        fill = CATALOG["column"].fill
        draw.rectangle((20, 20, 119, 59), fill=fill)
        draw.rectangle((160, 29, 199, 128), fill=fill)

        columns = detect_columns(image, uuid4(), "image/png")

        self.assertEqual(
            [column.body_bounds for column in columns], [(160, 29, 40, 100)]
        )
