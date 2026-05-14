#!/usr/bin/env python3
"""Build an EPUB from extracted Mirko epub.js reader pages.

Reads page_*.html files from ./epub_pages/ (produced by extract_mirko.py)
and produces a formatted .epub with preserved styling, auto-detected TOC,
embedded content images, and optional cover image.

Usage:
    python3 build_epub.py [--output FILE] [--cover PATH] \
        [--title TITLE] [--author AUTHOR] [--lang LANG] [--isbn ISBN]

Or edit the CONFIG section below directly.
"""

import argparse
import base64
import io
import json
import os
import re
import sys
import glob
from lxml import html as lxml_html
from lxml import etree
from ebooklib import epub

# ── Default config (override via CLI args or edit here) ──────────────────

DEFAULTS = dict(
    output_dir=os.path.join(os.getcwd(), "epub_pages"),
    output_file=None,
    cover_image=None,
    title="Unknown Title",
    author="Unknown Author",
    language="et",
    isbn="unknown",
    publisher="",
)

# ── CSS: preserves original epub.js / InDesign formatting classes ────────

CSS = """
body {
    font-family: Georgia, 'Times New Roman', serif;
    line-height: 1.6;
    margin: 1em;
    text-align: justify;
}
h1.vahekas-nr {
    font-size: 1.4em;
    font-weight: bold;
    text-align: left;
    margin-top: 2em;
    margin-bottom: 0.5em;
    page-break-before: always;
}
h1 {
    font-size: 1.4em;
    font-weight: bold;
    margin-top: 2em;
    margin-bottom: 0.5em;
    page-break-before: always;
}
h1:first-of-type, h1.vahekas-nr:first-of-type {
    page-break-before: avoid;
}
p.kursiiv {
    font-style: italic;
    margin-bottom: 0.5em;
}
p.Lepis_sis, p.Lepis_sis_taandeta {
    text-indent: 1.5em;
    margin: 0.3em 0;
    text-align: justify;
}
p.Lepis_sis_taandeta:first-child,
p.Lepis_sis:first-child {
    text-indent: 0;
}
span.ITALIC {
    font-style: italic;
}
span.CharOverride-1 {
    font-style: italic;
}
p.www {
    font-size: 0.85em;
    text-align: center;
}
p.Leib_isu_taandeta, p.Leib_isu_taandeta {
    margin: 0.5em 0;
}
div.Basic-Text-Frame {
    display: block;
}
._idGenObjectLayout-1 {
    display: none;
}
a[href^="#"] {
    color: inherit;
    text-decoration: none;
}
img {
    max-width: 100%;
    height: auto;
    display: block;
    margin: 1em auto;
}
div.center {
    text-align: center;
}
"""

# Void elements that must be self-closing in XHTML
VOID_ELEMENTS = frozenset({
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "param", "source", "track", "wbr",
})


class ImageManager:
    """Tracks embedded images across chapters, assigns EPUB paths."""

    def __init__(self):
        self.images = {}       # data_url_hash -> (filename, media_type, data)
        self.counter = 0

    def register(self, data_url):
        """Register a data: URL, return (epub_path, media_type) for it."""
        if data_url not in self.images:
            self.counter += 1
            # Determine extension from mime type (strip 'data:' prefix)
            mime_full = data_url.split(";")[0] if ";" in data_url else "image/png"
            mime = mime_full.removeprefix("data:") if mime_full.startswith("data:") else mime_full
            ext = {"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif",
                   "image/webp": "webp"}.get(mime.split("/")[-1], "png")
            fname = f"img_{self.counter:03d}.{ext}"
            # Decode base64 data
            b64 = data_url.split(",", 1)[1] if "," in data_url else ""
            try:
                img_data = base64.b64decode(b64)
            except Exception:
                return None, None
            self.images[data_url] = (fname, mime, img_data)
        else:
            fname, mime, _ = self.images[data_url]
        return f"../images/{fname}", mime


def _serialize_xhtml(element):
    """Serialize an lxml element tree to valid XHTML string."""
    parts = []
    _walk_xhtml(element, parts)
    return "".join(parts)


def _walk_xhtml(el, parts):
    """Recursively walk element tree, emitting valid XHTML."""
    if isinstance(el, str):
        parts.append(el
                     .replace("&", "&amp;")
                     .replace("<", "&lt;")
                     .replace(">", "&gt;")
                     .replace("\x00", "")
                     )
        return

    tag = el.tag
    if tag is None:
        return

    attrs_str = ""
    if el.attrib:
        attrs_parts = []
        for k, v in el.attrib.items():
            if k.startswith("{"):
                continue
            v_clean = v.replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;").replace(">", "&gt;")
            attrs_parts.append(f'{k}="{v_clean}"')
        attrs_str = " " + " ".join(attrs_parts) if attrs_parts else ""

    has_children = len(el) > 0 or (el.text and el.text.strip())

    if tag.lower() in VOID_ELEMENTS:
        parts.append(f"<{tag}{attrs_str}/>")
        return

    if has_children:
        parts.append(f"<{tag}{attrs_str}>")
        if el.text:
            _walk_xhtml(el.text, parts)
        for child in el:
            _walk_xhtml(child, parts)
            if child.tail:
                _walk_xhtml(child.tail, parts)
        parts.append(f"</{tag}>")
    else:
        parts.append(f"<{tag}{attrs_str}/>")


def clean_html(raw_html, img_mgr):
    """Clean raw iframe HTML into valid XHTML for EPUB embedding.

    Fixes:
      - &nbsp;-only <p> → empty <p> (spacing/blank lines)
      - void elements → self-closing XHTML
      - malformed tags → fixed by lxml parser
      - data: image URLs → replaced with EPUB-local paths (via img_mgr)
      - blob: / http: image URLs → removed (or alt-text placeholder)
      - internal epub hrefs (footnotes.html, split_*.html) → unwrapped
      - SVG containers → removed
      - null/control characters → stripped
    """
    # Let lxml parse &nbsp; as \xa0 (non-breaking space char); we strip it later

    try:
        doc = lxml_html.document_fromstring(raw_html)
    except Exception:
        return '<p>[Parsing error – content skipped]</p>'

    # Remove SVG containers (cover images rendered as SVG+blob)
    for svg in doc.xpath('//svg'):
        parent = svg.getparent()
        if parent is not None:
            parent.remove(svg)
        if parent is not None and parent.tag == 'div':
            gp = parent.getparent()
            if gp is not None and not parent.text.strip() and len(parent) == 0:
                gp.remove(parent)

    # Handle <img> elements
    for img in doc.xpath('//img'):
        src = img.get('src', '')
        alt = img.get('alt', '')

        if src.startswith('data:image'):
            # Embedded data URL — register with manager, replace src
            epub_path, mime = img_mgr.register(src)
            if epub_path:
                img.set('src', epub_path)
            else:
                # Failed to decode — replace with alt placeholder
                _replace_img_with_alt(img, alt)

        elif re.match(r'^img_\d+\.\w+$', src):
            # Bare filename from extract_mirko.py — map to EPUB path
            # Look up by stem since we may have converted .png → .jpg
            stem = re.sub(r'\.[^.]+$', '', src)
            # Find matching registered image by stem
            matched_path = None
            for data_url, (fname, _mime, _data) in img_mgr.images.items():
                if fname.startswith(stem + '.'):
                    matched_path = f"../images/{fname}"
                    break
            if matched_path:
                img.set('src', matched_path)
            else:
                _replace_img_with_alt(img, alt or src)

        elif src.startswith('blob:') or src.startswith('http'):
            # Non-portable URL — can't include, use alt text
            _replace_img_with_alt(img, alt)

    # Remove links pointing to internal epub resources that don't exist
    for a in doc.xpath('//a'):
        href = a.get('href', '')
        if (('footnotes' in href or 'split_' in href) and '.html' in href) or href.startswith('#'):
            parent = a.getparent()
            if parent is not None:
                idx = list(parent).index(a)
                text_content = a.text_content()
                if text_content:
                    span = lxml_html.Element('span')
                    span.text = text_content
                    parent.insert(idx, span)
                parent.remove(a)

    # Strip nbsp-only paragraphs to truly empty (they're spacing/blank lines)
    # lxml converts &nbsp; to \xa0; paragraphs with only \xa0 are spacing
    for p in doc.xpath('//p'):
        raw_text = (p.text or '').strip()
        if raw_text == '\xa0' or raw_text == '':
            if len(p) == 0:
                p.text = None  # empty <p></p> = blank line

    # Serialize children of <body> only
    bodies = doc.xpath('//body')
    if not bodies:
        return ''
    body_el = bodies[0]

    parts = []
    if body_el.text:
        _walk_xhtml(body_el.text, parts)
    for child in body_el:
        _walk_xhtml(child, parts)
        if child.tail:
            _walk_xhtml(child.tail, parts)
    result = ''.join(parts)

    # No post-processing nbsp fixes needed — handled in lxml tree above

    # Safety: catch any remaining undefined entities
    result = re.sub(
        r'&(?!amp;|lt;|gt;|quot;|apos;|#)([a-zA-Z][a-zA-Z0-9]*);',
        lambda m: f'&#{ord(m.group(2)[0]) if m.group(2) else "?"};',
        result,
    )

    return result.strip()


def _replace_img_with_alt(img, alt):
    """Replace an <img> element with an [alt] text placeholder."""
    parent = img.getparent()
    if parent is not None:
        idx = list(parent).index(img)
        if alt and alt.strip() and alt.lower() not in ('', 'pilt', 'image', 'cover'):
            placeholder = lxml_html.Element('p')
            placeholder.set('class', 'img-placeholder')
            em = etree.SubElement(placeholder, 'em')
            em.text = f'[{alt}]'
            parent.insert(idx, placeholder)
        parent.remove(img)


def detect_metadata(output_dir: str) -> dict:
    """Scrape title, author, ISBN, publisher from extracted pages.

    Looks for copyright/imprint pages (class 'www') and common patterns.
    Returns dict with any fields found; missing keys mean "not detected".
    """
    meta = {}
    page_files = sorted(
        glob.glob(os.path.join(output_dir, "page_*.html")),
        key=lambda f: int(re.search(r"page_(\d+)\.html", f).group(1)),
    )

    for pf in page_files:
        with open(pf, "r", encoding="utf-8") as f:
            text = f.read()

        # Strip tags for plain-text scanning
        plain = re.sub(r"<[^>]+>", " ", text)
        plain = re.sub(r"\s+", " ", plain).strip()

        if not plain or len(plain) < 20:
            continue

        # ISBN patterns
        if "isbn" not in meta:
            m = re.search(r'ISBN\s+([\d\-]+)', plain, re.IGNORECASE)
            if m:
                isbn = m.group(1).strip()
                # Prefer e-ISBN (longer) over print ISBN
                if "isbn" in meta and len(isbn) < len(meta["isbn"]):
                    continue
                meta["isbn"] = isbn

        # Publisher: "© Author ja Publisher, year" pattern
        if "publisher" not in meta:
            m = re.search(r'©\s*.+?\s+ja\s+(.+?)\s*,\s*\d{4}', plain)
            if m:
                meta["publisher"] = m.group(1).strip()

        # Author: look for © line or editor line
        if "author" not in meta:
            m = re.search(r'©\s*(.+?)\s+ja\s+.+?,\s*\d{4}', plain)
            if m:
                meta["author"] = m.group(1).strip()
            else:
                # Try "Toimetanud" / edited-by line for author hint
                m = re.search(r'Toimetanud\s+(.+)', plain)
                if m:
                    meta["author"] = m.group(1).strip()

        # Title: not usually on imprint page; check first content-rich page
        # Look for a large heading or first substantive paragraph
        if "title" not in meta and re.search(r'ISBN|isbn|www\.', plain):
            # This is an imprint/copyright page — title might be nearby
            # but we won't find it here. Continue scanning.
            pass

        # If we have everything (except title), stop early
        if all(k in meta for k in ("author", "publisher", "isbn")):
            break

    # Also check metadata.json written by extract_mirko.py (has title from reader UI)
    meta_path = os.path.join(output_dir, "metadata.json")
    if os.path.exists(meta_path):
        try:
            with open(meta_path, "r", encoding="utf-8") as f:
                extracted_meta = json.load(f)
            meta.update(extracted_meta)
        except (json.JSONDecodeError, IOError):
            pass

    return meta


def main():
    parser = argparse.ArgumentParser(description="Build EPUB from extracted Mirko pages")
    parser.add_argument("--output", "-o", default=None, help="Output .epub path")
    parser.add_argument("--cover", "-c", default=None, help="Cover image path (.webp/.png/.jpg)")
    parser.add_argument("--title", "-t", default=DEFAULTS["title"])
    parser.add_argument("--author", "-a", default=DEFAULTS["author"])
    parser.add_argument("--lang", "-l", default=DEFAULTS["language"])
    parser.add_argument("--isbn", "-i", default=DEFAULTS["isbn"])
    parser.add_argument("--publisher", "-p", default=DEFAULTS["publisher"])
    parser.add_argument("--input-dir", "-d", default=DEFAULTS["output_dir"],
                        help="Directory containing page_*.html files")
    args = parser.parse_args()

    output_dir = args.input_dir
    output_file = args.output or DEFAULTS["output_file"]
    cover_image = args.cover or DEFAULTS["cover_image"]

    # Auto-detect metadata from extracted pages unless overridden via CLI
    detected = detect_metadata(output_dir)
    title = args.title if args.title != DEFAULTS["title"] else detected.get("title", DEFAULTS["title"])
    author = args.author if args.author != DEFAULTS["author"] else detected.get("author", DEFAULTS["author"])
    isbn = args.isbn if args.isbn != DEFAULTS["isbn"] else detected.get("isbn", DEFAULTS["isbn"])
    publisher = args.publisher if args.publisher else detected.get("publisher", "")

    if detected:
        print(f"  Detected metadata: {detected}")

    if not os.path.isdir(output_dir):
        print(f"ERROR: Input directory not found: {output_dir}", file=sys.stderr)
        print("Run extract_mirko.sh first to produce page_*.html files.", file=sys.stderr)
        sys.exit(1)

    if not output_file:
        safe_title = re.sub(r'[^a-zA-ZäöüõÄÖÜÕ\-\s]', '', title).strip()[:40]
        output_file = os.path.join(os.getcwd(), f"{safe_title}.epub")

    book = epub.EpubBook()
    img_mgr = ImageManager()

    # ── Metadata ────────────────────────────────────────────────────────
    book.set_identifier(isbn)
    book.set_title(title)
    book.set_language(args.lang)
    book.add_author(author)
    if publisher:
        book.add_metadata("DC", "publisher", publisher)

    # ── CSS ─────────────────────────────────────────────────────────────
    style = epub.EpubItem(
        uid="style_nav",
        file_name="style/default.css",
        media_type="text/css",
        content=CSS.encode("utf-8"),
    )
    book.add_item(style)

    # ── Cover image ─────────────────────────────────────────────────────
    _cover_id = None

    def _set_cover_from_file(cover_path: str) -> str:
        """Set EPUB cover from an image file. Returns cover item ID or None."""
        nonlocal _cover_id
        try:
            from PIL import Image as PILImage
            import io as _io
            cover_img = PILImage.open(cover_path)
            buf = _io.BytesIO()
            fmt = "JPEG" if cover_img.mode != "RGBA" else "PNG"
            cover_img.save(buf, format=fmt, quality=95)
            cover_data = buf.getvalue()
            ext = "jpg" if fmt == "JPEG" else "png"
            fname = f"images/cover.{ext}"
            book.set_cover(fname, cover_data)
            cover_html = f'''<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="{args.lang}">
<head><title>Cover</title>
<link rel="stylesheet" type="text/css" href="../style/default.css"/>
</head>
<body style="text-align:center; margin:0; padding:0">
<img src="../{fname}" alt="Cover" style="max-width:100%;height:auto"/>
</body></html>'''
            cover_page = epub.EpubItem(
                uid="cover-page",
                file_name="text/cover.xhtml",
                media_type="application/xhtml+xml",
                content=cover_html.encode("utf-8"),
            )
            book.add_item(cover_page)
            _cover_id = "cover-page"
            print(f"  Cover: {cover_img.size[0]}x{cover_img.size[1]} ({fmt}) [from {os.path.basename(cover_path)}]")
            return _cover_id
        except Exception as e:
            print(f"  WARNING: Could not set cover from {cover_path}: {e}")
            return None

    # Priority: --cover CLI flag > auto-detect from page_1 (image-only page)
    if cover_image:
        if os.path.exists(cover_image):
            _set_cover_from_file(cover_image)
        else:
            print(f"  WARNING: Cover image not found: {cover_image}")
    else:
        # Auto-detect: if page_1.html is just an image, use it as cover
        page1_path = os.path.join(output_dir, "page_1.html")
        if os.path.exists(page1_path):
            with open(page1_path, "r", encoding="utf-8") as f:
                page1_content = f.read().strip()
            # Check if page 1 is essentially just a single <img> (cover page)
            text_only = re.sub(r'<[^>]+>', '', page1_content).strip()
            has_single_img = len(re.findall(r'<img\b', page1_content)) == 1
            if has_single_img and len(text_only) < 20:
                # Page 1 is a cover image — find the matching extracted image
                cover_candidate = os.path.join(output_dir, "images", "img_001.jpg")
                if os.path.exists(cover_candidate):
                    _set_cover_from_file(cover_candidate)
                else:
                    # Try other extensions
                    for ext in ("png", "webp", "gif"):
                        alt = os.path.join(output_dir, "images", f"img_001.{ext}")
                        if os.path.exists(alt):
                            _set_cover_from_file(alt)
                            break

    # ── Also load any pre-extracted images from images/ dir ─────────────
    # Convert to JPEG for smaller EPUB size; originals stay untouched on disk.
    images_dir = os.path.join(output_dir, "images")
    if os.path.isdir(images_dir):
        for img_file in sorted(glob.glob(os.path.join(images_dir, "img_*.*"))):
            basename = os.path.basename(img_file)
            stem = os.path.splitext(basename)[0]  # e.g. "img_001"
            jpg_name = f"{stem}.jpg"

            try:
                from PIL import Image as PILImage
                import io as _io
                pil_img = PILImage.open(img_file)
                # Handle RGBA/P mode — composite onto white background for JPEG
                if pil_img.mode in ("RGBA", "P", "LA"):
                    bg = PILImage.new("RGB", pil_img.size, (255, 255, 255))
                    if pil_img.mode == "P":
                        pil_img = pil_img.convert("RGBA")
                    bg.paste(pil_img, mask=pil_img.split()[-1] if pil_img.mode == "RGBA" else None)
                    pil_img = bg
                elif pil_img.mode != "RGB":
                    pil_img = pil_img.convert("RGB")
                _buf = _io.BytesIO()
                pil_img.save(_buf, format="JPEG", quality=85, optimize=True)
                img_data = _buf.getvalue()
            except Exception as e:
                print(f"  WARNING: Could not convert {basename} to JPEG: {e}")
                with open(img_file, "rb") as f:
                    img_data = f.read()
                jpg_name = basename  # keep original name if conversion fails

            fake_dataurl = f"data:image/jpeg;base64,{base64.b64encode(img_data).decode()}"
            img_mgr.register(fake_dataurl)
            print(f"  Pre-loaded image: {jpg_name} ({len(img_data)} bytes) [from {basename}]")

    # ── Chapters from extracted pages ───────────────────────────────────
    page_files = sorted(
        glob.glob(os.path.join(output_dir, "page_*.html")),
        key=lambda f: int(re.search(r"page_(\d+)\.html", f).group(1)),
    )

    if not page_files:
        print(f"ERROR: No page_*.html files found in {output_dir}", file=sys.stderr)
        sys.exit(1)

    print(f"Found {len(page_files)} unique pages")

    chapters = []
    toc_items = []

    for i, pf in enumerate(page_files):
        with open(pf, "r", encoding="utf-8") as f:
            raw_html = f.read()

        html_content = clean_html(raw_html, img_mgr)

        xhtml_content = f"""<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="{args.lang}">
<head>
    <title>Chapter {i+1}</title>
    <link rel="stylesheet" type="text/css" href="../style/default.css"/>
</head>
<body>
{html_content}
</body>
</html>"""

        fname = f"chapter_{i+1:03d}.xhtml"
        ch = epub.EpubItem(
            uid=f"chap_{i+1}",
            file_name=f"text/{fname}",
            media_type="application/xhtml+xml",
            content=xhtml_content.encode("utf-8"),
        )
        book.add_item(ch)
        chapters.append(ch)

        # Auto-detect chapter headings for TOC
        headings = re.findall(r'<h1[^>]*class="vahekas-nr"[^>]*>(.*?)</h1>', html_content)
        if not headings:
            headings = re.findall(r'<h1[^>]*>(.*?)</h1>', html_content)
        for h in headings:
            toc_items.append(epub.Link(f"text/{fname}", h, f"chap_{i+1}"))

    # ── Embed registered images into EPUB ──────────────────────────────
    for data_url, (fname, mime, img_data) in img_mgr.images.items():
        # Safety: ensure media-type is a valid MIME (not a data: URL)
        if not mime or '/' not in mime or mime.startswith('data:'):
            mime = 'image/png'
        img_item = epub.EpubImage(
            uid=f"img_{fname}",
            file_name=f"images/{fname}",
            media_type=mime,
            content=img_data,
        )
        book.add_item(img_item)
    if img_mgr.images:
        print(f"  Embedded {len(img_mgr.images)} content images")

    # ── TOC ─────────────────────────────────────────────────────────────
    if toc_items:
        book.toc = toc_items
    else:
        book.toc = [epub.Link("text/chapter_001.xhtml", title, "chap_1")]

    # ── Navigation & spine ──────────────────────────────────────────────
    book.add_item(epub.EpubNcx())
    book.add_item(epub.EpubNav())
    spine = ["nav"] + chapters
    if _cover_id:
        # Insert cover after nav (readers use meta name=\"cover\" for thumbnail)
        spine.insert(1, _cover_id)
    book.spine = spine

    # ── Write ───────────────────────────────────────────────────────────
    epub.write_epub(output_file, book, {})

    size_kb = os.path.getsize(output_file) / 1024
    print(f"\n✅ EPUB saved to {output_file}")
    print(f"   Size: {size_kb:.0f} KB")
    print(f"   Chapters: {len(chapters)}")
    print(f"   TOC entries: {len(toc_items)}")


if __name__ == "__main__":
    main()
