# Lied analysis viewer

A reader for a searchable collection of art songs: each song with its poem, a translation and one or more
commentaries. It is the viewer for a "Lied analysis" archive, published here as a tool that can be
turned into a password-protected website.

This repository holds the **tool only**. The archive itself (booklet texts and translations) is not included.

## What is here

- `site/` – the website: one page (`index.html`), the viewer script (`assets/lieder.js`), a small
  script that answers the viewer's search requests inside the browser (`assets/static-site.js`), and styles.
- `build/build_site.py` – reads an archive file (`lied_analysis.xml`, version 2 format) and writes the
  website with the archive encrypted in `data/lied.enc`.
- `build/publish_site.sh` – builds the website and publishes it with GitHub Pages.
- `build/lied_archive.py`, `build/search_query.py`, `build/nyrb_epub.py` – the archive reader and the
  search syntax, copied from the viewer's server code so that the website sorts and searches exactly like it.

## How the password works

GitHub Pages serves static files only, so the password cannot be checked by a server. Instead:

1. The archive is turned into one JSON file, compressed with gzip, and encrypted with AES-256-GCM.
   The key is derived from the password with PBKDF2-SHA256 (600,000 rounds, random salt).
2. The encrypted file is published with the website. Without the password it is unreadable.
3. In the browser the visitor types the password; the page decrypts the file in memory with the
   Web Crypto API. Nothing is stored, and a reload asks for the password again.

Use a long password (the build refuses fewer than 10 characters). Anyone who has the encrypted file can
try passwords offline, so the password is the only protection.

## Build the website

Needs Python 3.9 or newer with the packages in `build/requirements.txt`:

```bash
python3 -m pip install -r build/requirements.txt
python3 build/build_site.py path/to/lied_analysis.xml ~/lied-analysis-site
```

The password is asked for twice, without echo. Or set `LIED_SITE_PASSWORD` for a one-off build.
Open `~/lied-analysis-site/index.html` in a browser to test it. Opening it by double-click works for the
page, but the decryption needs a secure address, so test through a local server:

```bash
cd ~/lied-analysis-site && python3 -m http.server 8000
```

then open http://localhost:8000/ .

## Publish with GitHub Pages

```bash
build/publish_site.sh path/to/lied_analysis.xml
```

This builds the site into `~/lied-analysis-site`, creates the public repository `lied-analysis-site` in your
GitHub account (or pushes to it if it exists) and switches on Pages. Each publish adds a new encrypted
copy to the history of that repository.

## Not in the website

Choosing songs and exporting them as an EPUB: this needs the viewer's server, so the website leaves it out.
Searching and reading work fully in the browser.

## Keeping the viewer in sync

`site/assets/lieder.js`, `dialogs.js`, `fonts-pref.js`, `fonts.css`, `palettes.css` and `library.css` are copies
of the same files in the content viewer. `index.html` and `assets/static-site.js` and `static.css` are
specific to the website. The search code in `static-site.js` must follow `search_query.py` and
`lied_archive.py`; if you change the search rules there, change them here too.
