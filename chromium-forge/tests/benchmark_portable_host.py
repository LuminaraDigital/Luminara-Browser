"""Run paired catalog trials with a grant from the portable Win32 operator controls."""

import argparse
from functools import partial
from pathlib import Path

from .test_portable_operator_ui import operator_host, share_fixture


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True, help="fresh benchmark evidence directory")
    parser.add_argument("--pairs", type=int, choices=range(1, 101), metavar="1..100", default=10)
    args = parser.parse_args()
    from forge.benchmark_shared_host import run_host_pairs

    with operator_host() as host:
        run_host_pairs(partial(share_fixture, host, site_batch=True), args.out, host="portable-win32", pairs=args.pairs)


if __name__ == "__main__":
    main()
