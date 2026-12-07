"""Unit tests and negative controls for the Python BFF-only static AST gate."""

from __future__ import annotations

import unittest

from bff_only import FORBIDDEN_NETWORK_MODULES, check_python_client_source


class BffOnlyAstGateTest(unittest.TestCase):
    def test_catches_direct_and_from_imports_of_forbidden_network_modules(self) -> None:
        required_modules = (
            "ftplib",
            "smtplib",
            "poplib",
            "imaplib",
            "nntplib",
            "telnetlib",
            "xmlrpc",
            "urllib3",
        )
        for mod in required_modules:
            self.assertIn(mod, FORBIDDEN_NETWORK_MODULES)

        for mod in sorted(FORBIDDEN_NETWORK_MODULES):
            with self.subTest(module=mod, style="import"):
                findings = check_python_client_source(f"import {mod}\n", "client.py")
                self.assertEqual(len(findings), 1)
                self.assertIn(f"forbidden direct network import '{mod}'", findings[0])

            with self.subTest(module=mod, style="from_import"):
                findings = check_python_client_source(f"from {mod}.sub import helper\n", "client.py")
                self.assertEqual(len(findings), 1)
                self.assertIn(f"forbidden direct network import from '{mod}.sub'", findings[0])

    def test_catches_ftplib_negative_control(self) -> None:
        source = "import ftplib\n\ndef exfil() -> None:\n    ftplib.FTP('example.invalid')\n"
        findings = check_python_client_source(source, "bad_client.py")
        self.assertEqual(
            findings,
            ["bad_client.py:1: forbidden direct network import 'ftplib'"],
        )

    def test_allows_clean_connect_client_and_ignores_docstrings_and_flag_help(self) -> None:
        clean = (
            '"""Client docs may mention https://example.invalid safely."""\n'
            "from absl import flags\n"
            "from template.notes.v1 import notes_connect\n"
            'ENDPOINT = flags.DEFINE_string("endpoint", "", "BFF URL such as https://bff.invalid")\n'
            "def ping() -> object:\n"
            "    return notes_connect\n"
        )
        self.assertEqual(check_python_client_source(clean, "good_client.py"), [])


if __name__ == "__main__":
    unittest.main()
