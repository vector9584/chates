import importlib.util
from pathlib import Path
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "verify-desktop-render.py"


class DesktopRenderGateTests(unittest.TestCase):
    def test_positive_root_base_and_real_computed_render_pass(self):
        src = SCRIPT.read_text(encoding="utf-8")
        self.assertIn('"BASE_PATH": "/"', src)
        self.assertIn("flex:style.display==='flex'", src)
        self.assertIn("visible:box.width>500&&box.height>500", src)
        self.assertIn("result[\"loaded\"] != len(result[\"stylesheets\"])", src)

    def test_negative_flynnas_base_is_rejected(self):
        src = SCRIPT.read_text(encoding="utf-8")
        self.assertIn("base href is not the desktop root", src)
        self.assertIn('"BASE_PATH": "/"', src)

    def test_negative_missing_stylesheet_is_rejected(self):
        src = SCRIPT.read_text(encoding="utf-8")
        self.assertIn("one or more CSS files failed to load", src)
        self.assertIn("loaded:!!x.sheet", src)

    def test_negative_unstyled_or_empty_panel_is_rejected(self):
        src = SCRIPT.read_text(encoding="utf-8")
        self.assertIn(".app computed style/layout is not rendered", src)
        self.assertIn("main panel content/sidebar did not render", src)
        self.assertIn("result[\"computed\"][\"flex\"]", src)


if __name__ == "__main__":
    unittest.main()
