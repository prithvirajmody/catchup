"""Run every unit test in a random order; the seed is printed, and CATCHUP_TEST_SEED=<seed> replays an order.

Tests that only pass in one order are the largest cause of flaky Python tests (59% of flakiness across 22k PyPI
projects), and they hide real shared-state bugs. CI runs this instead of plain discovery.

    python -X utf8 app/tests/run_shuffled.py
"""
import os
import random
import sys
import unittest
from pathlib import Path


def flatten(suite):
    for t in suite:
        if isinstance(t, unittest.TestSuite):
            yield from flatten(t)
        else:
            yield t


if __name__ == "__main__":
    here = Path(__file__).resolve().parent
    seed = int(os.environ.get("CATCHUP_TEST_SEED") or random.randrange(1_000_000))
    tests = list(flatten(unittest.defaultTestLoader.discover(str(here), top_level_dir=str(here))))
    random.Random(seed).shuffle(tests)
    print(f"test order seed {seed} ({len(tests)} tests); replay with CATCHUP_TEST_SEED={seed}", flush=True)
    result = unittest.TextTestRunner(verbosity=1).run(unittest.TestSuite(tests))
    sys.exit(0 if result.wasSuccessful() else 1)
