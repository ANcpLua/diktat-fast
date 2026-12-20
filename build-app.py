#!/usr/bin/env python3
"""Build a standalone macOS Diktat Fast.app bundle from installed Electron + koffi."""
from __future__ import annotations

import argparse
import json
import plistlib
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

APP_FILES = (
    'package.json',
    'bridge-cli.cjs',
    'bridge.cjs',
    'cloud-guard.cjs',
    'connection-test.json',
    'connection-test.pcm',
    'connection-test.wav',
    'core.cjs',
    'credentials.cjs',
    'diagnostics.cjs',
    'hud-preload.cjs',
    'hud.css',
    'hud.html',
    'hud.js',
    'index.html',
    'lexicon.cjs',
    'live-audio-worklet.js',
    'live-capture.js',
    'live-core.cjs',
    'live-manager.cjs',
    'mac-integration.cjs',
    'main.cjs',
    'pcm.js',
    'preload.cjs',
    'renderer.js',
    'style.css',
    'text-destination.cjs',
    'trial-guard.cjs',
)


def resolve_runtime_app(source: Path, explicit: Path | None) -> Path:
    if explicit is not None:
        runtime = explicit.resolve()
        if not (runtime / 'Contents/MacOS/Electron').is_file():
            raise SystemExit(f'Expected an Electron .app bundle at {runtime} (missing Contents/MacOS/Electron).')
        return runtime

    electron_pkg = source / 'node_modules/electron'
    default_app = electron_pkg / 'dist/Electron.app'
    if (default_app / 'Contents/MacOS/Electron').is_file():
        return default_app.resolve()

    install_script = electron_pkg / 'install.js'
    if install_script.is_file():
        js_runtime = shutil.which('bun') or shutil.which('node')
        if not js_runtime:
            raise SystemExit('Electron binary is not downloaded yet and neither bun nor node was found on PATH.')
        subprocess.run([js_runtime, str(install_script)], cwd=str(source), check=True)
        if (default_app / 'Contents/MacOS/Electron').is_file():
            return default_app.resolve()

    raise SystemExit(
        'Electron runtime not found. Run `bun install` (or `npm install`) first, '
        'or pass --runtime-app /path/to/Electron.app.'
    )


def copy_runtime_modules(source: Path, runtime: Path, appdir: Path) -> None:
    dest_modules = appdir / 'node_modules'
    source_modules = source / 'node_modules'
    koffi_src = source_modules / 'koffi'

    if koffi_src.exists():
        koffi_real = koffi_src.resolve()
        dest_modules.mkdir(parents=True, exist_ok=True)
        shutil.copytree(koffi_real, dest_modules / 'koffi', symlinks=False)

        copied_native = False
        candidate_scopes = [source_modules / '@koromix', koffi_real.parent / '@koromix']
        seen_names: set[str] = set()
        for scope_dir in candidate_scopes:
            if not scope_dir.is_dir():
                continue
            for entry in sorted(scope_dir.iterdir()):
                if entry.name.startswith('koffi-darwin-') and entry.name not in seen_names:
                    target = dest_modules / '@koromix' / entry.name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copytree(entry.resolve(), target, symlinks=False)
                    seen_names.add(entry.name)
                    copied_native = True

        if not copied_native and not (dest_modules / 'koffi/build').exists():
            raise SystemExit('Installed koffi is missing macOS native bindings (@koromix/koffi-darwin-*). Re-run install on macOS.')
        return

    runtime_modules = runtime / 'Contents/Resources/app/node_modules'
    if (runtime_modules / 'koffi').exists():
        shutil.copytree(runtime_modules, dest_modules, symlinks=True)
        return

    raise SystemExit('Missing runtime dependency `koffi`. Run `bun install` (or `npm install`) first.')


def write_cli_wrapper(wrapper_path: Path, app_bundle: Path) -> None:
    wrapper = wrapper_path.expanduser().resolve()
    wrapper.parent.mkdir(parents=True, exist_ok=True)
    electron_bin = shlex.quote(str(app_bundle / 'Contents/MacOS/Electron'))
    cli_script = shlex.quote(str(app_bundle / 'Contents/Resources/app/bridge-cli.cjs'))
    content = (
        '#!/bin/sh\n'
        'export ELECTRON_RUN_AS_NODE=1\n'
        f'exec {electron_bin} {cli_script} "$@"\n'
    )
    wrapper.write_text(content, encoding='utf-8')
    wrapper.chmod(0o755)


def build_app(args: argparse.Namespace) -> Path:
    if sys.platform != 'darwin':
        raise SystemExit('build-app.py builds a macOS .app bundle and must be run on macOS.')

    source = Path(__file__).resolve().parent
    pkg = json.loads((source / 'package.json').read_text(encoding='utf-8'))
    version = str(pkg['version'])

    runtime = resolve_runtime_app(source, args.runtime_app)
    output = (args.output if args.output is not None else source / 'dist/Diktat Fast.app').expanduser().resolve()

    if output == runtime or runtime in output.parents or output in runtime.parents:
        raise SystemExit('Output path must not overlap with --runtime-app.')
    if output.exists():
        if not args.force:
            raise SystemExit(f'Output exists at {output}. Choose a new path or pass --force; no files were changed.')
        shutil.rmtree(output)

    output.parent.mkdir(parents=True, exist_ok=True)

    def runtime_ignore(where: str, names: list[str]) -> list[str]:
        return ['app'] if Path(where) == runtime / 'Contents/Resources' else []

    shutil.copytree(runtime, output, symlinks=True, ignore=runtime_ignore)

    appdir = output / 'Contents/Resources/app'
    appdir.mkdir(parents=True, exist_ok=True)
    for rel in APP_FILES:
        src = source / rel
        if not src.is_file():
            raise SystemExit(f'Missing required app file: {rel}')
        shutil.copy2(src, appdir / rel)

    copy_runtime_modules(source, runtime, appdir)

    infofile = output / 'Contents/Info.plist'
    with infofile.open('rb') as handle:
        info = plistlib.load(handle)
    info.update(
        CFBundleName='Diktat Fast',
        CFBundleDisplayName='Diktat Fast',
        CFBundleIdentifier=args.bundle_id,
        CFBundleShortVersionString=version,
        CFBundleVersion=args.build_number,
        NSMicrophoneUsageDescription='Diktat Fast records only when you start dictation and sends that audio to Gemini for live transcription.',
    )
    info.pop('CFBundleURLTypes', None)
    with infofile.open('wb') as handle:
        plistlib.dump(info, handle)

    if args.sign != 'none':
        subprocess.run(
            ['/usr/bin/codesign', '--force', '--deep', '--sign', args.sign, '--identifier', args.bundle_id, str(output)],
            check=True,
        )
        subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', str(output)], check=True)

    if args.cli_wrapper is not None:
        write_cli_wrapper(args.cli_wrapper, output)

    return output


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description='Build a standalone macOS Diktat Fast.app bundle.')
    parser.add_argument('--runtime-app', type=Path, default=None, help='Path to Electron.app (defaults to node_modules/electron/dist/Electron.app).')
    parser.add_argument('--output', type=Path, default=None, help='Destination .app path (defaults to dist/Diktat Fast.app).')
    parser.add_argument('--force', action='store_true', help='Replace an existing output bundle.')
    parser.add_argument('--bundle-id', default='com.ancplua.diktat.fast', help='CFBundleIdentifier and codesign identifier.')
    parser.add_argument('--build-number', default='8', help='CFBundleVersion value.')
    parser.add_argument('--sign', default='-', help='codesign identity ("-" for ad-hoc, or "none" to skip signing).')
    parser.add_argument('--cli-wrapper', type=Path, default=None, help='Optional path to write a diktat-fast CLI/MCP wrapper script.')
    return parser.parse_args(argv)


def main() -> None:
    args = parse_args()
    output = build_app(args)
    print(f'Built {output}.')


if __name__ == '__main__':
    main()
