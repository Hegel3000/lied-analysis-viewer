"""Read, search and export the song archive (Lied analysis).

lied_analysis.xml (built by tools/lieder/build_xml.py)
  <lied_archive version="2">
    <song id=… aliases="other record ids">
      <composer born=… died=… dates=…/>
      <title/> <title_translation lang=…/>
      <composition catalogue=… setting=… composed=… year=… published=…>note with <i/></composition>
      <poet born=… died=… dates=…/>
      <poem lang=…>text with line breaks, blank line between stanzas</poem>
      <translation lang=… translator=…>…</translation>
      <settings><setting ref="song id"/>…</settings>          other settings of the same poem
      <commentary id=… author=… lang=… source=… volume=… pages=… performers=…><p>… <i>…</i> …</p>…</commentary>
      …                                                       one per booklet or commentator
    </song>
  </lied_archive>
Version 1 files (<record> with one <source> and one <analysis>) are read as songs with one commentary.

The file is small, so it is parsed once and kept in memory until it changes on disk.
Paragraphs with italics are passed to the browser as runs: [[text, italic], …].
"""
from collections import Counter
from datetime import datetime, timezone
import re
from tempfile import SpooledTemporaryFile
from threading import RLock
import unicodedata
from uuid import uuid4
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

from lxml import etree as XML

from search_query import FIELD_BREAK, Query
from nyrb_epub import CONTAINER, DC, EPUB, LANG, OPF, XHTML, sub, xml_bytes

SAFE_PARSER = dict(resolve_entities=False, load_dtd=False, no_network=True, huge_tree=False)
SONG_TEXT = ("composer", "composer_dates", "title", "title_translation", "catalogue", "setting", "composed",
             "published", "poet", "poet_dates", "translator")
ID = re.compile(r"[A-Za-z0-9_.-]{1,64}")
FILTERS = {"composer": ("composer",), "poet": ("poet",), "title": ("title", "title_translation"),
           "analysis_author": ("analysis_author",), "catalogue": ("catalogue",)}
EXACT = ("source",)
SORTS = ("relevance", "composer", "catalogue", "title", "poet", "year", "analysis_author")
STYLE = """body{font-family:serif;line-height:1.55}
h1{line-height:1.2;margin:.2em 0 .1em;font-size:1.5em} h2{font-size:1.2em;margin:1.6em 0 .2em}
.composer{font-weight:bold;margin:.2em 0} .subtitle{font-style:italic;margin:0 0 .3em} .facts{font-size:.9em;margin:.2em 0}
.poem{margin:1em 0 1.2em} .poem p{margin:0;text-indent:0} .poem .stanza{margin:0 0 1em} .translation{font-style:italic}
.poet{font-variant:small-caps;font-size:.95em} .analysis p{margin:.7em 0} .byline{font-style:italic}
.source{font-size:.85em;margin-top:1.2em;border-top:1px solid;padding-top:.5em}"""


def fold(text):
    text = unicodedata.normalize("NFD", (text or "").lower())
    return " ".join(re.sub(r"[̀-ͯ]", "", text).replace("ß", "ss").split())


def sort_key(value):
    return fold(re.sub(r"^[»«„“‘\"'(\[]+", "", value or ""))


def name_key(value):
    """Sort people by surname: 'Ludwig van Beethoven' -> 'beethoven ludwig van beethoven'.
    'Anonymous' and bracketed additions are left as they are."""
    name = re.sub(r"\s*[(‘].*$", "", value or "").strip()
    words = name.split()
    return fold(f"{words[-1]} {name}") if len(words) > 1 else sort_key(value)


def catalogue_key(value):
    """'D30' -> ('d', 30, ''), so D30 sorts before D121."""
    m = re.match(r"^\s*([A-Za-z]*)\s*(\d+)(.*)$", value or "")
    return (m.group(1).lower(), int(m.group(2)), m.group(3)) if m else ((value or "").lower(), 10 ** 9, "")


def year_of(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def runs(node):
    """<p>text <i>title</i> more</p> -> [["text ", False], ["title", True], [" more", False]]."""
    out = []

    def add(text, italic):
        if not text:
            return
        if out and out[-1][1] == italic:
            out[-1][0] += text
        else:
            out.append([text, italic])
    if node is None:
        return out
    add(node.text, False)
    for child in node:
        add("".join(child.itertext()), child.tag == "i")
        add(child.tail, False)
    if out:
        out[0][0] = out[0][0].lstrip()
        out[-1][0] = out[-1][0].rstrip()
    return [r for r in out if r[0]]


SECTION_LABELS = {"recitativo", "recitative", "rezitativ", "aria", "arie", "arioso"}


def incipit(poem):
    """The first sung line of a poem, passing over speaker and section labels at its head:
    "THUSNELDA", "[Introduction]", "Recitativo", or the names of a dialogue's speakers: short unpunctuated
    lines that each open two or more stanzas ("Der Schwan" … "Der Adler" … "Der Schwan" … "Der Adler").
    A refrain that opens every stanza ("Bei dir allein") is not a label."""
    stanzas = [[line.strip() for line in s.split("\n") if line.strip()] for s in poem.split("\n\n")]
    lines = [line for s in stanzas for line in s]

    def short(line):
        return len(line.split()) <= 3 and not re.search(r"[,.;:!?’'\"“”»«-]", line)

    openings = [s[0] for s in stanzas if len(s) > 1 and short(s[0])]
    speakers = {line for line in openings if openings.count(line) > 1}
    if len(speakers) < 2:
        speakers = set()

    def label(line):
        if re.fullmatch(r"\[[^\]]*\].*", line) or re.fullmatch(r"(No|Nr\.?)\s*\d+[a-z]?", line):   # a cycle's numbers
            return True
        return short(line) and (line.isupper() or line.lower() in SECTION_LABELS or line in speakers)

    for line in lines:
        if not label(line):
            return line
    return lines[0] if lines else ""


def plain(paragraph):
    return "".join(text for text, _ in paragraph)


def song_row(node):
    """One <song> (or a version 1 <record>) as a dict for the browser."""
    el = {tag: node.find(tag) for tag in ("composer", "title_translation", "composition", "poet", "poem",
                                          "translation")}
    get = lambda tag, name: (el[tag].get(name, "") if el[tag] is not None else "")
    text = lambda tag: ((node.findtext(tag) or "").strip())
    if node.tag == "record":                      # version 1: one source, one analysis
        source, analysis = node.find("source"), node.find("analysis")
        attrs = lambda n, name: n.get(name, "") if n is not None else ""
        commentaries = [{"id": node.get("id"), "author": attrs(analysis, "author"), "lang": attrs(analysis, "lang"),
                         "source": text("source"), "volume": attrs(source, "volume"), "pages": attrs(source, "pages"),
                         "performers": text("performers"),
                         "analysis": [runs(p) for p in node.iterfind("analysis/p")]}]
    else:
        commentaries = [{"id": c.get("id", ""), "author": c.get("author", ""), "lang": c.get("lang", ""),
                         "source": c.get("source", ""), "volume": c.get("volume", ""), "pages": c.get("pages", ""),
                         "performers": c.get("performers", ""), "analysis": [runs(p) for p in c.iterfind("p")]}
                        for c in node.iterfind("commentary")]
    authors = list(dict.fromkeys(c["author"] for c in commentaries if c["author"]))
    return {
        "id": node.get("id"),
        "aliases": (node.get("aliases") or "").split(),
        "composer": text("composer"), "composer_dates": get("composer", "dates"),
        "title": text("title"), "title_translation": text("title_translation"),
        "title_translation_lang": get("title_translation", "lang"),
        "catalogue": get("composition", "catalogue"), "setting": get("composition", "setting"),
        "composed": get("composition", "composed"), "year": year_of(get("composition", "year")),
        "published": get("composition", "published"), "composition_note": runs(el["composition"]),
        "poet": text("poet"), "poet_dates": get("poet", "dates"),
        "poem": (el["poem"].text or "") if el["poem"] is not None else "",
        "poem_lang": get("poem", "lang"),
        "translation": (el["translation"].text or "") if el["translation"] is not None else "",
        "translation_lang": get("translation", "lang"), "translator": get("translation", "translator"),
        "settings": [s.get("ref") for s in node.iterfind("settings/setting") if s.get("ref")],
        "commentaries": commentaries,
        "analysis_author": " · ".join(authors),
    }


def source_line(c):
    """'The Hyperion Schubert Edition, vol. 12'; a volume that is a title is given as such."""
    volume = c.get("volume") or ""
    if not volume:
        return c.get("source") or ""
    return f"{c['source']}, vol. {volume}" if re.fullmatch(r"\d+[a-z]?", volume) else f"{c['source']}: {volume}"


class LiedArchive:
    def __init__(self, path, revision):
        self.path, self.revision = path, revision
        self.lock = RLock()
        self.key = None
        self.data = None

    # ---------- loading ----------

    def load(self):
        with self.lock:
            key = self.revision(self.path.stat())
            if key == self.key:
                return self.data
            tree = XML.parse(str(self.path), XML.XMLParser(**SAFE_PARSER))
            root = tree.getroot()
            if root.tag != "lied_archive" or tree.docinfo.doctype:
                raise ValueError("Expected <lied_archive> without a DTD")
            records, order, aliases = {}, [], {}
            for node in root:
                if node.tag not in ("song", "record"):
                    continue
                rid = node.get("id")
                if not rid or rid in records or not ID.fullmatch(rid):
                    raise ValueError("Invalid or duplicate song record ID")
                row = song_row(node)
                for alias in row["aliases"]:
                    if ID.fullmatch(alias):
                        aliases[alias] = rid
                folded = {field: fold(row[field]) for field in SONG_TEXT}
                folded["analysis_author"] = fold(" · ".join(c["author"] for c in row["commentaries"]))
                folded["source"] = fold(" · ".join(c["source"] for c in row["commentaries"]))
                folded["performers"] = fold(" · ".join(c["performers"] for c in row["commentaries"]))
                commentary = " ".join(plain(p) for c in row["commentaries"] for p in c["analysis"])
                full = FIELD_BREAK.join([*folded.values(), fold(row["poem"]), fold(row["translation"]), fold(commentary)])
                sources = {fold(c["source"]) for c in row["commentaries"]}
                records[rid] = {"row": row, "fold": folded, "full": full, "seq": len(order), "sources": sources}
                order.append(rid)
            for alias in [a for a in aliases if a in records]:
                del aliases[alias]
            for rec in records.values():           # a setting that is not in the file is left out
                rec["row"]["settings"] = [ref for ref in rec["row"]["settings"] if ref in records]
            if self.revision(self.path.stat()) != key:
                raise ValueError("The song archive changed while being read. Please retry.")
            self.key, self.data = key, {"records": records, "order": order, "aliases": aliases}
            return self.data

    # ---------- search ----------

    def search(self, args):
        data = self.load()
        query = Query(args.get("q", ""))
        tokens = query.required
        filters = [(FILTERS[f], fold(args.get(f, ""))) for f in FILTERS if fold(args.get(f, ""))]
        exact = [(f, fold(args.get(f, ""))) for f in EXACT if fold(args.get(f, ""))]
        start, end = year_of(args.get("from")), year_of(args.get("to"))
        hits = []
        for rid in data["order"]:
            rec = data["records"][rid]
            if query and not query.matches(rec["full"]):
                continue
            if any(not any(value in rec["fold"][f] for f in fields) for fields, value in filters):
                continue
            if any(value not in rec["sources"] for field, value in exact):
                continue
            year = rec["row"]["year"]
            if (start or end) and year is None:
                continue
            if start and year < start or end and year > end:
                continue
            hits.append(rec)
        sort, _, direction = (args.get("sort") or "relevance:desc").partition(":")
        if sort == "relevance":
            self.order(hits, "composer", "asc")
            if tokens:   # stable: title matches first, then names, then full-text matches
                def rank(rec):
                    f = rec["fold"]
                    titles = f["title"] + " " + f["title_translation"]
                    if all(t in titles for t in tokens):
                        return 0
                    names = " ".join((f["composer"], f["poet"], f["analysis_author"], f["catalogue"]))
                    return 1 if all(t in names for t in tokens) else 2
                hits.sort(key=rank)
        else:
            self.order(hits, sort, direction)
        return hits

    @staticmethod
    def order(hits, sort, direction):
        if sort not in SORTS or sort == "relevance":
            sort = "composer"
        reverse = direction == "desc"
        row = lambda r: r["row"]
        if sort == "year":
            hits.sort(key=lambda r: (row(r)["year"] or 0, catalogue_key(row(r)["catalogue"])), reverse=reverse)
            hits.sort(key=lambda r: row(r)["year"] is None)      # undated always last
        elif sort in ("composer", "catalogue"):
            hits.sort(key=lambda r: (name_key(row(r)["composer"]), catalogue_key(row(r)["catalogue"]), r["seq"]),
                      reverse=reverse)
        else:
            key = name_key if sort in ("poet", "analysis_author") else sort_key
            hits.sort(key=lambda r: (key(row(r)[sort]), name_key(row(r)["composer"]),
                                     catalogue_key(row(r)["catalogue"])), reverse=reverse)

    @staticmethod
    def summary(rec):
        row = rec["row"]
        return {key: row[key] for key in ("id", "composer", "composer_dates", "title", "title_translation",
                                          "catalogue", "setting", "composed", "year", "poet", "poet_dates",
                                          "analysis_author")} | {
            "incipit": incipit(row["poem"]),
            "commentaries": [{"author": c["author"], "source": source_line(c)} for c in row["commentaries"]],
            "settings": len(row["settings"])}

    def resolve(self, rid):
        """A song id, or the id of a record merged into a song -> the song id (None if unknown)."""
        data = self.load()
        return rid if rid in data["records"] else data["aliases"].get(rid)

    def record(self, rid):
        data = self.load()
        rec = data["records"].get(self.resolve(rid) or "")
        if rec is None:
            return None
        row = dict(rec["row"])
        row["commentaries"] = [c | {"source_line": source_line(c)} for c in row["commentaries"]]
        row["settings"] = [{key: other["row"][key] for key in ("id", "composer", "composer_dates", "title",
                                                                "catalogue", "setting", "year", "poet")}
                           for other in (data["records"].get(ref) for ref in row["settings"]) if other]
        return row

    def facets(self):
        data = self.load()
        rows = [data["records"][rid]["row"] for rid in data["order"]]

        def distinct(values):
            return sorted({v for v in values if v}, key=sort_key)
        years = [r["year"] for r in rows if r["year"] is not None]
        commentaries = [c for r in rows for c in r["commentaries"]]
        poets = sorted({r["poet"] for r in rows if r["poet"]}, key=name_key)
        composers = sorted({r["composer"] for r in rows if r["composer"]}, key=name_key)
        songs_by = Counter(r["composer"] for r in rows if r["composer"])
        return {"composer": composers, "composerSongs": {c: songs_by[c] for c in composers}, "poet": poets,
                "analysis_author": sorted({c["author"] for c in commentaries if c["author"]}, key=name_key),
                "source": distinct(c["source"] for c in commentaries),
                "minYear": min(years, default=None), "maxYear": max(years, default=None),
                "totalRecords": len(rows), "commentaries": len(commentaries),
                "poets": len(poets), "composers": len(composers)}

    # ---------- EPUB ----------

    def epub(self, title, ids, order):
        """Build an EPUB 3 with one chapter per song: poem, translation and analysis."""
        data = self.load()
        chosen = [data["records"][rid] for rid in dict.fromkeys(self.resolve(i) for i in ids) if rid]
        sort, _, direction = (order or "composer:asc").partition(":")
        self.order(chosen, sort, direction)
        stream = SpooledTemporaryFile(max_size=8 * 1024 * 1024, mode="w+b")
        try:
            with ZipFile(stream, "w", compression=ZIP_DEFLATED, compresslevel=6) as book:
                book.writestr("mimetype", b"application/epub+zip", compress_type=ZIP_STORED)
                book.writestr("META-INF/container.xml", CONTAINER)
                book.writestr("EPUB/style.css", STYLE)
                package = XML.Element(f"{{{OPF}}}package", nsmap={None: OPF, "dc": DC},
                                      attrib={"version": "3.0", "unique-identifier": "book-id", LANG: "en"})
                metadata = sub(package, "metadata")
                for key, value in (("identifier", "urn:uuid:" + str(uuid4())), ("title", title), ("language", "en")):
                    node = XML.SubElement(metadata, f"{{{DC}}}{key}")
                    node.text = value
                    if key == "identifier":
                        node.set("id", "book-id")
                sub(metadata, "meta", datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                    property="dcterms:modified")
                manifest = sub(package, "manifest")
                sub(manifest, "item", id="nav", href="nav.xhtml", properties="nav", **{"media-type": "application/xhtml+xml"})
                sub(manifest, "item", id="css", href="style.css", **{"media-type": "text/css"})
                spine = sub(package, "spine")
                sub(spine, "itemref", idref="nav")
                nav, nav_body = page(title)
                sub(nav_body, "h1", title)
                toc = sub(nav_body, "nav", **{f"{{{EPUB}}}type": "toc"})
                sub(toc, "h2", "Contents")
                listing = sub(toc, "ol")
                for i, rec in enumerate(chosen, 1):
                    row = rec["row"]
                    chapter = f"{row['composer']} – {row['title']}"
                    if row["catalogue"]:
                        chapter += f", {row['catalogue']}"
                    if row["analysis_author"]:
                        chapter += f" ({row['analysis_author']})"
                    identifier, file = f"lied-{i}", f"lied-{i}.xhtml"
                    sub(sub(listing, "li"), "a", chapter, href=file)
                    sub(manifest, "item", id=identifier, href=file, **{"media-type": "application/xhtml+xml"})
                    sub(spine, "itemref", idref=identifier)
                    doc, body = page(chapter)
                    header = sub(body, "header")
                    composer = row["composer"] + (f" ({row['composer_dates']})" if row["composer_dates"] else "")
                    sub(header, "p", composer, **{"class": "composer"})
                    sub(header, "h1", row["title"])
                    if row["title_translation"]:
                        sub(header, "p", row["title_translation"], **{"class": "subtitle"})
                    if row["composition_note"]:
                        add_runs(sub(header, "p", **{"class": "facts"}), row["composition_note"])
                    stanzas(sub(body, "div", **{"class": "poem", "lang": lang_code(row["poem_lang"])}), row["poem"])
                    poet = row["poet"] + (f" ({row['poet_dates']})" if row["poet_dates"] else "")
                    if poet:
                        sub(body, "p", poet, **{"class": "poet"})
                    if row["translation"]:
                        sub(body, "h2", "Translation")
                        stanzas(sub(body, "div", **{"class": "poem translation"}), row["translation"])
                        if row["translator"]:
                            sub(body, "p", f"Translation: {row['translator']}", **{"class": "byline"})
                    others = [data["records"][ref]["row"] for ref in row["settings"] if ref in data["records"]]
                    if others:
                        names = "; ".join(f"{o['composer']}, {o['title']}" + (f" ({o['catalogue']})" if o["catalogue"] else "")
                                          for o in others)
                        sub(body, "p", f"Other settings of this poem: {names}", **{"class": "facts"})
                    several = len(row["commentaries"]) > 1
                    for c in row["commentaries"]:
                        heading = "Commentary" + (f": {source_line(c)}" if several else "")
                        sub(body, "h2", heading)
                        if c["author"]:
                            sub(body, "p", c["author"], **{"class": "byline"})
                        text = sub(body, "div", **{"class": "analysis"})
                        for paragraph in c["analysis"]:
                            add_runs(sub(text, "p"), paragraph)
                        sub(body, "p", "Source: " + ", ".join(x for x in (source_line(c), c["performers"]) if x),
                            **{"class": "source"})
                    book.writestr("EPUB/" + file, xml_bytes(doc))
                book.writestr("EPUB/nav.xhtml", xml_bytes(nav))
                book.writestr("EPUB/package.opf", xml_bytes(package))
            stream.seek(0)
            return stream
        except BaseException:
            stream.close()
            raise


def lang_code(name):
    return {"german": "de", "english": "en", "french": "fr", "italian": "it", "russian": "ru",
            "spanish": "es"}.get((name or "").lower(), "und")


def stanzas(parent, text):
    for stanza in re.split(r"\n\s*\n", (text or "").strip()):
        block = sub(parent, "div", **{"class": "stanza"})
        for line in stanza.split("\n"):
            sub(block, "p", line or " ")


def add_runs(parent, paragraph):
    last = None
    for text, italic in paragraph:
        if italic:
            last = sub(parent, "i", text)
        elif last is None:
            parent.text = (parent.text or "") + text
        else:
            last.tail = (last.tail or "") + text


def page(title):
    root = XML.Element(f"{{{XHTML}}}html", nsmap={None: XHTML, "epub": EPUB}, attrib={"lang": "en", LANG: "en"})
    head = sub(root, "head")
    sub(head, "title", title)
    sub(head, "link", rel="stylesheet", type="text/css", href="style.css")
    return root, sub(root, "body")
