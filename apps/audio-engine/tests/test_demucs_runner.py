from __future__ import annotations

import unittest
from unittest import mock
from pathlib import Path

from demucs_runner import (
    DemucsRunner,
    INSTRUMENTAL_AUDIO_FILTER,
    _build_demucs_cli,
    _expected_demucs_outputs,
)


class DemucsTwoStemPipelineTests(unittest.TestCase):
    def test_instrumental_does_not_apply_eq_bass_reduction_or_loudness_normalization(self) -> None:
        self.assertIsNone(INSTRUMENTAL_AUDIO_FILTER)

    def test_capabilities_require_a_real_cuda_tensor_operation(self) -> None:
        class FakeCuda:
            def __init__(self) -> None:
                self.synchronized = False

            def is_available(self) -> bool:
                return True

            def device_count(self) -> int:
                return 1

            def get_device_name(self, index: int) -> str:
                return "Test CUDA GPU"

            def synchronize(self) -> None:
                self.synchronized = True

            def empty_cache(self) -> None:
                return None

        class FakeTorch:
            float32 = "float32"

            def __init__(self) -> None:
                self.cuda = FakeCuda()

            def ones(self, shape, *, device, dtype):
                self.assertions = (shape, device, dtype)
                return object()

            def matmul(self, left, right):
                return object()

        fake_torch = FakeTorch()
        runner = DemucsRunner()
        with mock.patch.dict("sys.modules", {"torch": fake_torch}):
            capabilities = runner.get_capabilities()

        self.assertTrue(capabilities["cuda_available"])
        self.assertEqual(capabilities["device_name"], "Test CUDA GPU")
        self.assertTrue(fake_torch.cuda.synchronized)

    def test_cli_uses_approved_two_stem_settings(self) -> None:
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
