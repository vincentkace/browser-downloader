#!/usr/bin/env python3
"""Offline Docker layer organizer and docker-load archive assembler."""

from __future__ import annotations

import argparse
import base64
import copy
import gzip
import hashlib
import io
import json
import os
import shutil
import sys
import tarfile
import tempfile
from pathlib import Path
from typing import Any


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Read Downloads + NetFetch plan, verify local layers, assemble a "
            "docker load TAR, and organize the result into one folder. "
            "This script never accesses the network."
        )
    )
    parser.add_argument(
        "--plan",
        help="NetFetch Docker plan JSON (default: newest netfetch-docker-*.json)",
    )
    parser.add_argument(
        "--downloads-dir",
        help="Browser Downloads directory (default: ~/Downloads)",
    )
    parser.add_argument(
        "--output-dir",
        help="Organized output directory (default: Downloads/netfetch-docker-<taskId>)",
    )
    parser.add_argument("--output", help="Override final TAR path")
    parser.add_argument(
        "--keep-downloads",
        action="store_true",
        help="Copy layers instead of moving them out of Downloads",
    )
    return parser.parse_args()


def compact_json(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode(
        "utf-8"
    )


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def digest_hex(digest: str) -> str:
    value = str(digest or "").lower()
    if value.startswith("sha256:"):
        value = value[7:]
    if len(value) != 64 or any(char not in "0123456789abcdef" for char in value):
        raise ValueError(f"Invalid SHA-256 digest: {digest}")
    return value


def layer_filename(index: int, digest: str) -> str:
    return f"layer-{index:02d}-{digest[:12]}.bin"


def default_downloads_dir() -> Path:
    return Path.home() / "Downloads"


def find_plan(args: argparse.Namespace, downloads_dir: Path) -> Path:
    if args.plan:
        plan = Path(args.plan).expanduser().resolve()
        if not plan.is_file():
            raise FileNotFoundError(f"Plan not found: {plan}")
        return plan

    candidates: list[Path] = []
    for directory in (
        Path(__file__).resolve().parent,
        Path.cwd(),
        downloads_dir,
    ):
        if directory.is_dir():
            candidates.extend(directory.glob("netfetch-docker-*.json"))
    candidates = sorted(
        {candidate.resolve() for candidate in candidates if candidate.is_file()},
        key=lambda item: item.stat().st_mtime,
        reverse=True,
    )
    if not candidates:
        raise FileNotFoundError(
            "No netfetch-docker-*.json found. "
            "Click '一键下载到 Downloads' on the Docker page first, "
            "or pass --plan <file>."
        )
    return candidates[0]


def find_local_layer(
    search_dirs: list[Path],
    expected_digest: str,
    expected_size: int,
    digest_cache: dict[str, Path],
) -> Path | None:
    if expected_digest in digest_cache:
        return digest_cache[expected_digest]
    files: list[Path] = []
    for directory in search_dirs:
        if directory.is_dir():
            files.extend(
                candidate
                for candidate in directory.iterdir()
                if candidate.is_file()
                and not candidate.name.lower().endswith(
                    (".part", ".crdownload", ".tmp")
                )
            )
    preferred = [
        candidate
        for candidate in files
        if expected_digest[:12] in candidate.name
    ]
    for candidate in preferred + [item for item in files if item not in preferred]:
        if expected_size > 0 and candidate.stat().st_size != expected_size:
            continue
        digest = sha256_file(candidate)
        digest_cache[digest] = candidate
        if digest == expected_digest:
            return candidate
    return None


def clean_config_for_legacy_layer(
    config: dict[str, Any], layer_id: str, parent_id: str
) -> dict[str, Any]:
    layer_config = copy.deepcopy(config)
    layer_config.pop("history", None)
    layer_config.pop("rootfs", None)
    layer_config.pop("rootfS", None)
    layer_config["id"] = layer_id
    if parent_id:
        layer_config["parent"] = parent_id
    return layer_config


def make_layer_metadata(
    config: dict[str, Any],
    index: int,
    count: int,
    layer_id: str,
    parent_id: str,
) -> dict[str, Any]:
    if index == count - 1:
        return clean_config_for_legacy_layer(config, layer_id, parent_id)
    history = [
        item
        for item in config.get("history", [])
        if not item.get("empty_layer")
    ]
    item = history[index] if index < len(history) else {}
    metadata: dict[str, Any] = {
        "created": item.get("created")
        or config.get("created")
        or "1970-01-01T00:00:00Z",
        "container_config": {
            "Hostname": "",
            "Domainname": "",
            "User": "",
            "AttachStdin": False,
            "AttachStdout": False,
            "AttachStderr": False,
            "Tty": False,
            "OpenStdin": False,
            "StdinOnce": False,
            "Env": None,
            "Cmd": [item["created_by"]] if item.get("created_by") else None,
            "Image": "",
            "Volumes": None,
            "WorkingDir": "",
            "Entrypoint": None,
            "OnBuild": None,
            "Labels": None,
        },
        "id": layer_id,
    }
    if parent_id:
        metadata["parent"] = parent_id
    return metadata


def add_bytes(tar: tarfile.TarFile, name: str, data: bytes) -> None:
    info = tarfile.TarInfo(name)
    info.size = len(data)
    info.mode = 0o644
    info.mtime = 0
    info.uid = 0
    info.gid = 0
    info.uname = "root"
    info.gname = "root"
    tar.addfile(info, io.BytesIO(data))


def add_file(tar: tarfile.TarFile, name: str, path: Path) -> None:
    info = tarfile.TarInfo(name)
    info.size = path.stat().st_size
    info.mode = 0o644
    info.mtime = 0
    info.uid = 0
    info.gid = 0
    info.uname = "root"
    info.gname = "root"
    with path.open("rb") as handle:
        tar.addfile(info, handle)


def is_gzip_layer(path: Path, media_type: str) -> bool:
    lowered = media_type.lower()
    if "zstd" in lowered:
        raise ValueError(
            f"Layer {path.name} uses zstd compression; this offline assembler "
            "currently supports gzip and uncompressed layers."
        )
    if "gzip" in lowered or lowered.endswith("+gzip"):
        return True
    with path.open("rb") as handle:
        magic = handle.read(4)
    if magic == b"\x28\xb5\x2f\xfd":
        raise ValueError(
            f"Layer {path.name} uses zstd compression; this offline assembler "
            "currently supports gzip and uncompressed layers."
        )
    return magic[:2] == b"\x1f\x8b"


def assemble_archive(
    plan: dict[str, Any],
    layer_paths: list[Path],
    output: Path,
) -> None:
    layers = plan["layers"]
    config_bytes = base64.b64decode(plan["configBytesBase64"])
    config = json.loads(config_bytes.decode("utf-8"))
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary_output = output.with_suffix(output.suffix + ".part")
    try:
        with tarfile.open(temporary_output, "w", format=tarfile.USTAR_FORMAT) as tar:
            add_bytes(tar, "manifest.json", compact_json(plan["archiveManifest"]))
            add_bytes(tar, "repositories", compact_json(plan["repositories"]))
            config_name = f"{digest_hex(plan['configDigest'])}.json"
            add_bytes(tar, config_name, config_bytes)

            for index, (layer, local) in enumerate(zip(layers, layer_paths)):
                layer_id = layer["layerId"]
                parent_id = layers[index - 1]["layerId"] if index else ""
                add_bytes(tar, f"{layer_id}/VERSION", b"1.0")
                add_bytes(
                    tar,
                    f"{layer_id}/json",
                    compact_json(
                        make_layer_metadata(
                            config,
                            index,
                            len(layers),
                            layer_id,
                            parent_id,
                        )
                    ),
                )

                if is_gzip_layer(local, str(layer.get("mediaType") or "")):
                    with tempfile.NamedTemporaryFile(
                        dir=output.parent, suffix=".layer.tar", delete=False
                    ) as temp_handle:
                        temp_path = Path(temp_handle.name)
                    try:
                        with gzip.open(local, "rb") as source, temp_path.open(
                            "wb"
                        ) as target:
                            shutil.copyfileobj(source, target, length=1024 * 1024)
                        add_file(tar, f"{layer_id}/layer.tar", temp_path)
                    finally:
                        temp_path.unlink(missing_ok=True)
                else:
                    add_file(tar, f"{layer_id}/layer.tar", local)
                print(f"Added layer {index + 1}/{len(layers)}: {layer_id}", flush=True)
        os.replace(temporary_output, output)
    except Exception:
        temporary_output.unlink(missing_ok=True)
        raise


def organize_files(
    plan_path: Path,
    layer_paths: list[Path],
    plan: dict[str, Any],
    output_dir: Path,
    keep_downloads: bool,
) -> None:
    layers_dir = output_dir / "layers"
    layers_dir.mkdir(parents=True, exist_ok=True)
    layer_files: list[Path] = []
    for index, (layer, source) in enumerate(zip(plan["layers"], layer_paths)):
        digest = digest_hex(layer["digest"])
        destination = layers_dir / layer_filename(index, digest)
        if source.resolve() != destination.resolve():
            if destination.exists():
                destination.unlink()
            if keep_downloads:
                shutil.copy2(source, destination)
            else:
                shutil.move(str(source), str(destination))
        layer_files.append(destination)

    organized_plan = output_dir / "netfetch-plan.json"
    if plan_path.resolve() != organized_plan.resolve():
        if organized_plan.exists():
            organized_plan.unlink()
        if keep_downloads:
            shutil.copy2(plan_path, organized_plan)
        else:
            shutil.move(str(plan_path), str(organized_plan))

    for source, destination in zip(layer_paths, layer_files):
        print(f"Layer: {destination}")


def main() -> int:
    args = parse_args()
    downloads_dir = (
        Path(args.downloads_dir).expanduser().resolve()
        if args.downloads_dir
        else default_downloads_dir().resolve()
    )
    if not downloads_dir.is_dir():
        raise FileNotFoundError(f"Downloads directory not found: {downloads_dir}")
    plan_path = find_plan(args, downloads_dir)
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    layers = plan.get("layers")
    if not isinstance(layers, list) or not layers:
        raise ValueError("Plan contains no layers.")
    task_id = str(plan.get("taskId") or "image")
    output_dir = (
        Path(args.output_dir).expanduser().resolve()
        if args.output_dir
        else downloads_dir / f"netfetch-docker-{task_id}"
    )
    output = (
        Path(args.output).expanduser().resolve()
        if args.output
        else output_dir / str(plan.get("fileName") or "image.tar")
    )
    search_dirs = [output_dir / "layers", downloads_dir, plan_path.parent]
    digest_cache: dict[str, Path] = {}
    layer_paths: list[Path] = []
    for index, layer in enumerate(layers):
        digest = digest_hex(layer["digest"])
        expected_size = int(layer.get("size") or 0)
        local = find_local_layer(
            search_dirs, digest, expected_size, digest_cache
        )
        if local is None:
            raise FileNotFoundError(
                f"Layer {index + 1}/{len(layers)} not found in Downloads: "
                f"{layer_filename(index, digest)} (SHA-256 {digest})"
            )
        layer_paths.append(local)

    print("Mode: offline (no network access)")
    print(f"Plan: {plan_path}")
    print(f"Downloads: {downloads_dir}")
    print(f"Output folder: {output_dir}")
    assemble_archive(plan, layer_paths, output)
    organize_files(plan_path, layer_paths, plan, output_dir, args.keep_downloads)
    print("")
    print(f"Created: {output}")
    print(f"Load with: docker load -i \"{output}\"")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(f"ERROR: {error}", file=sys.stderr)
        raise SystemExit(1)
