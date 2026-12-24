#!/usr/bin/env python3
"""Assemble a docker-load compatible archive from a NetFetch Docker plan."""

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
import urllib.request
from pathlib import Path
from typing import Any


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Download/verify Docker layers and assemble a docker load TAR."
    )
    parser.add_argument("--plan", required=True, help="NetFetch Docker plan JSON")
    parser.add_argument(
        "--layers-dir",
        help="Directory containing browser-downloaded layers (optional)",
    )
    parser.add_argument("--output", help="Output TAR path")
    parser.add_argument(
        "--proxy",
        help="HTTP(S) proxy URL, for example http://127.0.0.1:10808",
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


def build_download_opener(proxy: str | None) -> urllib.request.OpenerDirector:
    handlers: list[Any] = []
    if proxy:
        handlers.append(
            urllib.request.ProxyHandler({"http": proxy, "https": proxy})
        )
    return urllib.request.build_opener(*handlers)


def download_layer(
    url: str,
    destination: Path,
    expected_digest: str,
    expected_size: int,
    opener: urllib.request.OpenerDirector,
) -> None:
    if not url.startswith("https://"):
        raise ValueError(f"Refusing non-HTTPS layer URL: {url}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    partial = destination.with_suffix(destination.suffix + ".part")
    request = urllib.request.Request(
        url, headers={"User-Agent": "NetFetch-Docker-Assembler/1.0"}
    )
    print(f"Downloading {destination.name} ...", flush=True)
    with opener.open(request, timeout=120) as response, partial.open("wb") as output:
        while True:
            chunk = response.read(1024 * 1024)
            if not chunk:
                break
            output.write(chunk)
    actual_size = partial.stat().st_size
    if expected_size > 0 and actual_size != expected_size:
        partial.unlink(missing_ok=True)
        raise ValueError(
            f"Layer size mismatch for {destination.name}: "
            f"expected {expected_size}, got {actual_size}"
        )
    actual_digest = sha256_file(partial)
    if actual_digest != expected_digest:
        partial.unlink(missing_ok=True)
        raise ValueError(
            f"Layer SHA-256 mismatch for {destination.name}: "
            f"expected {expected_digest}, got {actual_digest}"
        )
    os.replace(partial, destination)


def find_local_layer(
    layers_dir: Path,
    expected_digest: str,
    expected_size: int,
    digest_cache: dict[str, Path],
) -> Path | None:
    if not layers_dir.exists():
        return None
    if expected_digest in digest_cache:
        return digest_cache[expected_digest]
    files = [
        candidate
        for candidate in layers_dir.iterdir()
        if candidate.is_file() and not candidate.name.endswith(".part")
    ]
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
            f"Layer {path.name} uses zstd compression; install zstandard support "
            "or use an uncompressed/gzip layer."
        )
    if "gzip" in lowered or lowered.endswith("+gzip"):
        return True
    with path.open("rb") as handle:
        return handle.read(2) == b"\x1f\x8b"


def assemble(plan: dict[str, Any], layers_dir: Path, output: Path, proxy: str | None) -> None:
    layers = plan.get("layers")
    if not isinstance(layers, list) or not layers:
        raise ValueError("Plan contains no layers.")
    config_bytes = base64.b64decode(plan["configBytesBase64"])
    config = json.loads(config_bytes.decode("utf-8"))
    opener = build_download_opener(proxy)
    digest_cache: dict[str, Path] = {}
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary_output = output.with_suffix(output.suffix + ".part")

    try:
        with tarfile.open(temporary_output, "w", format=tarfile.USTAR_FORMAT) as tar:
            add_bytes(tar, "manifest.json", compact_json(plan["archiveManifest"]))
            add_bytes(tar, "repositories", compact_json(plan["repositories"]))
            config_name = f"{digest_hex(plan['configDigest'])}.json"
            add_bytes(tar, config_name, config_bytes)

            for index, layer in enumerate(layers):
                digest = digest_hex(layer["digest"])
                expected_size = int(layer.get("size") or 0)
                local = find_local_layer(
                    layers_dir, digest, expected_size, digest_cache
                )
                if local is None:
                    local = layers_dir / layer_filename(index, digest)
                    download_layer(
                        layer["downloadUrl"],
                        local,
                        digest,
                        expected_size,
                        opener,
                    )
                    digest_cache[digest] = local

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


def main() -> int:
    args = parse_args()
    plan_path = Path(args.plan).expanduser().resolve()
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    task_id = str(plan.get("taskId") or "image")
    layers_dir = (
        Path(args.layers_dir).expanduser().resolve()
        if args.layers_dir
        else plan_path.parent / f"netfetch-docker-layers-{task_id}"
    )
    output = (
        Path(args.output).expanduser().resolve()
        if args.output
        else plan_path.parent / str(plan.get("fileName") or "image.tar")
    )
    print(f"Plan: {plan_path}")
    print(f"Layers: {layers_dir}")
    print(f"Output: {output}")
    assemble(plan, layers_dir, output, args.proxy)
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
