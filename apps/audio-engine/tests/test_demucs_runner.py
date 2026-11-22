from __future__ import annotations

import unittest

try:
    import torch
except ImportError:  # pragma: no cover - dependency is declared by the audio-engine image
    torch = None

from demucs_runner import _combine_instrumental_stems


@unittest.skipIf(torch is None, "PyTorch is required for Demucs runner tests")
class DemucsStemCombinationTests(unittest.TestCase):
    def test_instrumental_adds_all_non_vocal_stems_without_modifying_them(self) -> None:
        drums = torch.tensor([[0.1, 0.2], [0.3, 0.4]], dtype=torch.float32)
        bass = torch.tensor([[0.5, 0.6], [0.7, 0.8]], dtype=torch.float32)
        other = torch.tensor([[0.9, 1.0], [1.1, 1.2]], dtype=torch.float32)
        vocals = torch.tensor([[4.0, 4.0], [4.0, 4.0]], dtype=torch.float32)

        instrumental, vocal_stem = _combine_instrumental_stems({
            "drums": drums,
            "bass": bass,
            "other": other,
            "vocals": vocals,
        })

        expected = drums + bass + other
        self.assertTrue(torch.equal(instrumental, expected))
        self.assertIs(vocal_stem, vocals)
        self.assertTrue(torch.equal(bass, torch.tensor(
            [[0.5, 0.6], [0.7, 0.8]], dtype=torch.float32
        )))

    def test_missing_vocals_stem_fails_clearly(self) -> None:
        with self.assertRaisesRegex(ValueError, "does not contain a vocals stem"):
            _combine_instrumental_stems({"drums": torch.ones((2, 4))})

    def test_missing_accompaniment_fails_clearly(self) -> None:
        with self.assertRaisesRegex(ValueError, "no accompaniment stems"):
            _combine_instrumental_stems({"vocals": torch.ones((2, 4))})


if __name__ == "__main__":
    unittest.main()
