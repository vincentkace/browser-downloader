#!/usr/bin/env python3
"""Restore a NetFetch Git Bundle into a normal local Git repository."""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Clone a .bundle file with the local Git client."
    )
    parser.add_argument("bundle", help="Path to the downloaded .bundle file")
    parser.add_argument(
        "output",
        nargs="?",
        help="Output repository directory (default: bundle filename without extension)",
    )
    parser.add_argument(
        "branch",
        nargs="?",
        help="Optional branch name to clone",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    git_executable = shutil.which("git")
    if not git_executable:
        print(
            "ERROR: Git was not found. Install Git and make sure `git` is in PATH.",
            file=sys.stderr,
        )
        return 1

    bundle = Path(args.bundle).expanduser().resolve()
    if not bundle.is_file():
        print(f"ERROR: Bundle not found: {bundle}", file=sys.stderr)
        return 1

    output = (
        Path(args.output).expanduser().resolve()
        if args.output
        else bundle.with_suffix("")
    )
    command = [git_executable, "clone"]
    if args.branch:
        command.extend(["--branch", args.branch])
    command.extend([str(bundle), str(output)])

    print(f"Bundle: {bundle}")
    print(f"Output: {output}")
    completed = subprocess.run(command)
    if completed.returncode != 0:
        return completed.returncode

    verify = subprocess.run(
        [git_executable, "-C", str(output), "fsck", "--full"]
    )
    if verify.returncode != 0:
        return verify.returncode

    print("")
    print(f"Repository ready: {output}")
    print(f'Run: cd "{output}"')
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(130)
