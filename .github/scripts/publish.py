"""Publish Keeps in two stages. Only the Android job publishes the release."""

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory


def gh(*args):
    return subprocess.check_output(["gh", "release", *args], text=True)


def releases():
    fields = "tagName,isDraft,isLatest,isPrerelease"
    rows = json.loads(gh("list", "--limit", "100", "--json", fields))
    return {row["tagName"]: row for row in rows}


def version(tag):
    match = re.fullmatch(r"v(\d+)\.(\d+)\.(\d+)", tag)
    return tuple(map(int, match.groups())) if match else ()


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def upload(tag, files):
    """A successful upload can take a moment to appear in the release API."""
    expected = {p.name: "sha256:" + digest(p) for p in files}
    gh("upload", tag, *files, "--clobber")
    for attempt in range(3):
        if attempt:
            time.sleep(5)
        try:
            assets = json.loads(gh("view", tag, "--json", "assets"))["assets"]
        except subprocess.CalledProcessError:
            continue
        found = {a["name"]: a["digest"] for a in assets if a["state"] == "uploaded"}
        if expected.items() <= found.items():
            print(f"Verified {tag}", *expected)
            return
    raise RuntimeError(f"Could not verify uploaded files for {tag}: {list(expected)}")


def download_manifest(tag, directory):
    gh("download", tag, "--pattern", "latest.json", "--dir", directory)
    return directory / "latest.json"


def android(tag, out):
    rows = releases()
    if tag in rows and not rows[tag]["isDraft"]:
        # A rerun after a Mac failure must never hide or replace a live APK.
        print(f"{tag} already published")
        return

    apk = out / f"Keeps-android-{tag}.apk"
    shutil.copyfile("bundles/app-release.apk", apk)
    checksum = apk.with_suffix(".apk.sha256")
    checksum.write_text(f"{digest(apk)}  {apk.name}\n")
    files = [apk, checksum]

    previous = next((t for t, row in rows.items() if row["isLatest"]), None)
    if previous:
        # Its URLs point at the previous tag, so existing Macs can still update.
        try:
            files.append(download_manifest(previous, out))
        except subprocess.CalledProcessError:
            print(f"::warning::No Mac manifest available from {previous}")

    if tag not in rows:
        gh(
            "create",
            tag,
            "--draft",
            "--verify-tag",
            "--title",
            f"Keeps {tag}",
            "--generate-notes",
        )
    upload(tag, files)
    # A slow build of an older tag must not move the latest release backwards.
    flags = []
    if previous and version(tag) and version(previous):
        flags.append("--latest=" + str(version(tag) > version(previous)).lower())
    gh("edit", tag, "--draft=false", *flags)
    if json.loads(gh("view", tag, "--json", "isDraft"))["isDraft"]:
        raise RuntimeError(f"{tag} is still a draft")


def macos(tag, out):
    assets = json.loads(gh("view", tag, "--json", "assets"))["assets"]
    backup = None
    if any(a["name"] == "latest.json" for a in assets):
        backup = download_manifest(tag, out / "previous")
        if json.loads(backup.read_text())["version"] == tag[1:]:
            print(f"Mac updates for {tag} already published")
            return

    files = []
    platforms = {}
    repo = os.environ["GITHUB_REPOSITORY"]
    for arch, name in (("aarch64", "apple-silicon"), ("x86_64", "intel")):
        base = Path(f"mac/bundle-macos-{arch}")
        for suffix in (".dmg", ".app.tar.gz", ".app.tar.gz.sig"):
            # Require exactly one file per architecture and type.
            (source,) = base.rglob(f"*{suffix}")
            dest = out / f"Keeps-macos-{name}{suffix}"
            shutil.copyfile(source, dest)
            files.append(dest)
        tarball = f"Keeps-macos-{name}.app.tar.gz"
        signature = (out / f"{tarball}.sig").read_text().strip()
        if not signature:
            raise ValueError(f"Empty signature for {tarball}")
        entry = {
            "signature": signature,
            "url": f"https://github.com/{repo}/releases/download/{tag}/{tarball}",
        }
        platforms[f"darwin-{arch}"] = platforms[f"darwin-{arch}-app"] = entry

    manifest = out / "latest.json"
    manifest.write_text(
        json.dumps(
            {
                "version": tag[1:],
                "notes": "",
                "pub_date": datetime.now(timezone.utc).strftime(
                    "%Y-%m-%dT%H:%M:%S.000Z"
                ),
                "platforms": platforms,
            },
            indent=2,
        )
    )
    upload(tag, files)
    # gh --clobber removes the old file first. Restore it if the switch fails.
    try:
        upload(tag, [manifest])
    except Exception:
        if backup:
            upload(tag, [backup])
        raise


def prune(tag, out):
    rows = releases()
    if not rows.get(tag, {}).get("isLatest"):
        return
    older = sorted(
        (
            t
            for t, row in rows.items()
            if version(t)
            and not row["isDraft"]
            and not row["isPrerelease"]
            and version(t) < version(tag)
        ),
        key=version,
        reverse=True,
    )
    if len(older) < 2:
        return
    # The previous Android release can still point to an earlier Mac build.
    rollback = download_manifest(older[0], out)
    mac_tag = "v" + json.loads(rollback.read_text())["version"]
    for old in older[1:]:
        if old != mac_tag:
            print("Deleting old release", old)
            gh("delete", old, "--cleanup-tag", "-y")


if __name__ == "__main__":
    job = {"android": android, "macos": macos, "prune": prune}[sys.argv[1]]
    tag = os.environ["GITHUB_REF_NAME"]
    with TemporaryDirectory() as directory:
        job(tag, Path(directory))
