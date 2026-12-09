from contextlib import redirect_stdout
from io import StringIO
import unittest

from forge.cli import main


class CliHelpTest(unittest.TestCase):
    def test_profile_path_renders_in_help(self) -> None:
        for args in (["--help"], ["uninstall-desktop", "--help"]):
            with self.subTest(args=args), redirect_stdout(StringIO()) as stdout:
                with self.assertRaises(SystemExit) as result:
                    main(args)
                self.assertEqual(result.exception.code, 0)
                self.assertIn("%LOCALAPPDATA%", stdout.getvalue())
