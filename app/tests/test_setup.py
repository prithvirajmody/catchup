import importlib.util, json, sys, tempfile, unittest
from pathlib import Path
from unittest import mock

APP = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("catchup_setup_api_test", APP / "setup_api.py")
setup_api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup_api)
cli = setup_api.cli


class SetupApiTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.patches = [mock.patch.object(cli, "PROFILE", self.tmp / "profile.json"),
                        mock.patch.object(cli, "CALENDAR", self.tmp / "calendar.json"),
                        mock.patch.object(cli, "COURSES", self.tmp / "courses"),
                        mock.patch.object(cli, "looks_like_canvas", lambda url: url.endswith("canvas.good.edu"))]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()

    def test_profile_needs_name_and_canvas(self):
        with self.assertRaises(ValueError):
            setup_api.save_profile({"canvas_url": "canvas.good.edu"})
        with self.assertRaises(ValueError):
            setup_api.save_profile({"name": "Ana"})

    def test_profile_normalizes_canvas_and_defaults_pronouns(self):
        r = setup_api.save_profile({"name": " Ana ", "canvas_url": "Canvas.Good.edu/courses/12", "engine": "claude"})
        self.assertTrue(r["ok"])
        saved = json.loads((self.tmp / "profile.json").read_text())
        self.assertEqual(saved["canvas_url"], "https://canvas.good.edu")
        self.assertEqual(saved["name"], "Ana")
        self.assertEqual(saved["pronouns"], "they/them")

    def test_profile_asks_before_saving_an_address_that_isnt_canvas(self):
        r = setup_api.save_profile({"name": "Ana", "canvas_url": "example.com"})
        self.assertIn("confirm", r)
        self.assertFalse((self.tmp / "profile.json").exists())
        self.assertTrue(setup_api.save_profile({"name": "Ana", "canvas_url": "example.com", "force": True})["ok"])

    def test_profile_keeps_chosen_courses(self):
        (self.tmp / "profile.json").write_text(json.dumps({"courses": [5, 6], "canvas_url": "https://canvas.good.edu"}))
        setup_api.save_profile({"name": "Ana", "canvas_url": "canvas.good.edu"})
        self.assertEqual(json.loads((self.tmp / "profile.json").read_text())["courses"], [5, 6])

    def test_calendar_keeps_tasks_and_days(self):
        (self.tmp / "calendar.json").write_text(json.dumps({"tasks": [{"title": "PS 5"}], "days": {"2030-01-02": 0},
                                                            "block_minutes": 60}))
        setup_api.save_calendar({"weekday": "2.5", "weekend": 4, "bedtime": "23:00"})
        cal = json.loads((self.tmp / "calendar.json").read_text())
        self.assertEqual(cal["tasks"], [{"title": "PS 5"}])
        self.assertEqual(cal["days"], {"2030-01-02": 0})
        self.assertEqual(cal["block_minutes"], 60)
        self.assertEqual(cal["weekly_hours"]["mon"], 2.5)
        self.assertEqual(cal["weekly_hours"]["sun"], 4)
        self.assertEqual(cal["bedtime"], "23:00")

    def test_calendar_rejects_non_numbers(self):
        with self.assertRaises(ValueError):
            setup_api.save_calendar({"weekday": "lots", "weekend": 1})

    def test_roadmap_and_sync_inputs_are_checked(self):
        with self.assertRaises(ValueError):
            setup_api.start_roadmaps({"slugs": ["../etc"]})
        with self.assertRaises(ValueError):
            setup_api.start_sync({"ids": ["abc"]})

    def test_parse_pick(self):
        self.assertEqual(cli.parse_pick("1 3-4", 5), [0, 2, 3])
        self.assertEqual(cli.parse_pick("all", 3), [0, 1, 2])
        self.assertEqual(cli.parse_pick("9", 3), [])


if __name__ == "__main__":
    unittest.main()
