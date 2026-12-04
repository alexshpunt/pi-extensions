#!/usr/bin/env python3
"""Package the built pi-usage runtime and its locked JS dependencies for Herdr."""

import hashlib
import json
from pathlib import Path
import sys
import zipfile


ROOT = Path(__file__).resolve().parents[3]
USAGE = ROOT / "packages/pi-usage"
TUI = ROOT / "packages/pi-tui-kit"
LOCK = json.loads((ROOT / "package-lock.json").read_text(encoding="utf-8"))["packages"]
FIXED_DATE = (2026, 1, 1, 0, 0, 0)


def npm_dependency(name):
    for base in (TUI, ROOT):
        package = base / "node_modules" / name
        key = package.relative_to(ROOT).as_posix()
        if key in LOCK and (package / "package.json").is_file():
            spec = json.loads((package / "package.json").read_text(encoding="utf-8"))
            if spec["name"] != name or spec["version"] != LOCK[key]["version"]:
                raise ValueError(f"{name} does not match package-lock.json")
            if spec.get("dependencies") or spec.get("optionalDependencies"):
                raise ValueError(f"{name} has additional runtime dependencies")
            return package
    raise FileNotFoundError(name)


def package_files(base, runtime_dirs):
    files = [base / "package.json"]
    files.extend(path for path in base.iterdir() if path.name.upper().startswith(("LICENSE", "NOTICE", "COPYING")))
    if len(files) == 1:
        raise FileNotFoundError(f"{base.name} has no license or notice")
    for name in runtime_dirs:
        folder = base / name
        if not folder.is_dir():
            raise FileNotFoundError(folder)
        files.extend(path for path in folder.rglob("*") if path.is_file() or path.is_symlink())
    return files


def write_package(out):
    spec = json.loads((USAGE / "package.json").read_text(encoding="utf-8"))
    tui = json.loads((TUI / "package.json").read_text(encoding="utf-8"))
    dependency_dirs = {
        "diff": ["libcjs", "libesm"],
        "grok-mermaid": ["dist"],
        "highlight.js": ["lib", "es"],
    }
    if set(spec["dependencies"]) != {"@narumitw/pi-tui-kit"} or set(tui["dependencies"]) != set(dependency_dirs):
        raise ValueError("Update the bundle inventory for changed runtime dependencies")
    if not (USAGE / "dist/index.ts").is_file():
        raise FileNotFoundError("Build pi-usage before packaging")
    items = {
        "": (USAGE, ["dist"]),
        "node_modules/@narumitw/pi-tui-kit/": (TUI, ["dist"]),
        **{f"node_modules/{name}/": (npm_dependency(name), dirs) for name, dirs in dependency_dirs.items()},
    }
    if out.exists():
        raise FileExistsError(out)
    with zipfile.ZipFile(out, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for prefix, (base, folders) in items.items():
            for source in sorted(package_files(base, folders)):
                if not source.is_file() or not source.resolve().is_relative_to(base):
                    raise ValueError(f"Not a package-local file: {source}")
                relative = source.relative_to(base).as_posix()
                if source.resolve() != source:
                    raise ValueError(f"Package files must not be links: {relative}")
                info = zipfile.ZipInfo(prefix + relative, FIXED_DATE)
                info.create_system = 3
                info.external_attr = 0o100644 << 16
                archive.writestr(info, source.read_bytes(), zipfile.ZIP_DEFLATED, compresslevel=9)
    print(hashlib.sha256(out.read_bytes()).hexdigest())


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: package-herdr-windows.py <output.zip>")
    write_package(Path(sys.argv[1]))
