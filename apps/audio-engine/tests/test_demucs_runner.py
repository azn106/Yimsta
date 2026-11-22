from __future__ import annotations

import unittest

try:
    import torch
except ImportError:  # pragma: no cover - dependency is declared by the audio-engine image
    torch = None

from demucs_runner import _normalise_demucs_input, _restore_demucs_output_scale


@unittest.skipIf(torch is None, "PyTorch is required for Demucs runner tests")
class DemucsAudioScaleTests(unittest.TestCase):
    def test_normalisation_and_scale_restoration_round_trip(self) -> None:
        # Stereo signal with a non-zero DC offset and a known amplitude scale.
        wav = torch.tensor(
            [
                [-0.7, -0.2, 0.1, 0.8],
                [-0.5, 0.0, 0.3, 0.6],
            ],
            dtype=torch.float32,
        )

        normalised, mean, std = _normalise_demucs_input(wav, torch)
        restored = _restore_demucs_output_scale(normalised, mean, std)

        self.assertTrue(torch.allclose(restored, wav, atol=1e-6, rtol=1e-6))

    def test_silent_input_uses_safe_unit_scale(self) -> None:
        wav = torch.zeros((2, 16), dtype=torch.float32)

        normalised, mean, std = _normalise_demucs_input(wav, torch)
        restored = _restore_demucs_output_scale(normalised, mean, std)

        self.assertTrue(torch.isfinite(normalised).all())
        self.assertTrue(torch.isfinite(restored).all())
        self.assertTrue(torch.equal(restored, wav))


if __name__ == "__main__":
    unittest.main()
