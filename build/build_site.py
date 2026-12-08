#!/usr/bin/env python3
"""Build the password-protected website of the Lied analysis collection.

    python3 build/build_site.py path/to/lied_analysis.xml OUTPUT_DIR

OUTPUT_DIR receives a copy of site/ plus data/lied.enc: the whole archive as gzip-compressed
JSON, encrypted with AES-256-GCM. The key is derived from the password with PBKDF2-SHA256.
Nothing readable is published: the browser decrypts the file only after the password is typed.

The password comes from the LIED_SITE_PASSWORD environment variable, or is asked for without
echo (and must be typed twice). Requires lxml and cryptography (see build/requirements.txt).
"""
import argparse
import getpass
import gzip
import json
import os
import secrets
import shutil
import struct
import sys
import unicodedata
from hashlib import pbkdf2_hmac
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

HERE = Path(__file__).resolve().parent
SITE = HERE.parent / "site"
sys.path.insert(0, str(HERE))
from lied_archive import LiedArchive  # noqa: E402  (vendored copy of the viewer's reader)

MAGIC = b"LIEDENC1"        # file format, read by site/assets/static-site.js
ROUNDS = 600_000           # PBKDF2-SHA256 rounds; stored in the file
MIN_PASSWORD = 10


def revision(info):
    return f"{info.st_size:x}-{info.st_mtime_ns:x}"


def archive_payload(xml_path):
    """Everything the website needs: search fields per song, song summaries, full records, facets."""
    archive = LiedArchive(xml_path, revision)
    data = archive.load()
    records = {}
    for rid in data["order"]:
        rec = data["records"][rid]
        records[rid] = {
            "fold": rec["fold"],
            "full": rec["full"],
            "sources": sorted(rec["sources"]),
            "seq": rec["seq"],
            "summary": archive.summary(rec),
        }
    return {
        "order": data["order"],
        "aliases": data["aliases"],
        "records": records,
        "details": {rid: archive.record(rid) for rid in data["order"]},
        "facets": archive.facets(),
    }, len(data["order"])


def password_from_user():
    password = os.environ.get("LIED_SITE_PASSWORD")
    if password is None:
        password = getpass.getpass("Website password: ")
        if password != getpass.getpass("Type it again: "):
            sys.exit("The two passwords differ.")
    password = unicodedata.normalize("NFC", password)
    if len(password) < MIN_PASSWORD:
        sys.exit(f"Use a password of at least {MIN_PASSWORD} characters.")
    return password


def encrypt(plain, password):
    salt, nonce = secrets.token_bytes(16), secrets.token_bytes(12)
    key = pbkdf2_hmac("sha256", password.encode("utf-8"), salt, ROUNDS, dklen=32)
    body = AESGCM(key).encrypt(nonce, gzip.compress(plain, 9), None)
    return MAGIC + struct.pack(">I", ROUNDS) + salt + nonce + body


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("xml", type=Path, help="lied_analysis.xml")
    parser.add_argument("output", type=Path, help="folder to write the website to (its previous build is replaced; a .git folder is kept)")
    args = parser.parse_args()

    payload, count = archive_payload(args.xml)
    plain = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    password = password_from_user()
    blob = encrypt(plain, password)

    out = args.output.expanduser().resolve()
    out.mkdir(parents=True, exist_ok=True)
    for old in out.iterdir():            # replace the previous build, keep a git history (.git) if there is one
        if old.name != ".git":
            shutil.rmtree(old) if old.is_dir() else old.unlink()
    shutil.copytree(SITE, out, ignore=shutil.ignore_patterns("data", ".DS_Store"), dirs_exist_ok=True)
    (out / "data").mkdir()
    (out / "data" / "lied.enc").write_bytes(blob)
    (out / ".nojekyll").write_bytes(b"")          # GitHub Pages: serve every file as it is
    print(f"{count} songs; archive {len(plain) / 1e6:.1f} MB as JSON, {len(blob) / 1e6:.1f} MB encrypted")
    print(f"website written to {out}")


if __name__ == "__main__":
    main()
