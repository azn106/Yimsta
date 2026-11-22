from __future__ import annotations

import unittest
from pathlib import Path

from demucs_runner import (
    INSTRUMENTAL_AUDIO_FILTER,
    _build_demucs_cli,
    _expected_demucs_outputs,
)


class DemucsTwoStemPipelineTests(unittest.TestCase):
    def test_instrumental_uses_existing_gain_trim_and_subtle_low_shelf_reduction(self) -> None:
        self.assertEqual(
            INSTRUMENTAL_AUDIO_FILTER,
            "volume=-7.4dB,bass=g=-1.5:f=100:width_type=q:width=0.7",
        )

    def test_cli_matches_yimly_two_stem_settings(self) -> None:
        cli = _build_demucs_cli(
            "/input/SZA - Saturn.mp3",
            "/tmp/demucs-output",
        )

        self.assertEqual(
            cli,
            [
                "-n", "htdemucs",
                "-o", "/tmp/demucs-output",
                "--device", "cuda",
                "--shifts", "1",
                "--overlap", "0.250",
                "--clip-mode", "none",
                "--float32",
                "--two-stems=vocals",
                "/input/SZA - Saturn.mp3",
            ],
        )

    def test_cli_uses_requested_model_without_changing_other_settings(self) -> None:
        cli = _build_demucs_cli(
            "/input/song.flac",
            "/tmp/output",
            model_name="htdemucs",
        )

        self.assertEqual(cli[1], "htdemucs")
        self.assertIn("--two-stems=vocals", cli)
        self.assertIn("--shifts", cli)
        self.assertIn("1", cli)
        self.assertIn("--overlap", cli)
        self.assertIn("0.250", cli)

    def test_expected_outputs_point_to_official_two_stem_files(self) -> None:
        instrumental, vocals = _expected_demucs_outputs(
            "/input/SZA - Saturn.mp3",
            "/tmp/demucs-output",
        )

        self.assertEqual(
            instrumental,
            Path("/tmp/demucs-output/htdemucs/SZA - Saturn/no_vocals.wav"),
        )
        self.assertEqual(
            vocals,
            Path("/tmp/demucs-output/htdemucs/SZA - Saturn/vocals.wav"),
        )


if __name__ == "__main__":
    unittest.main()
