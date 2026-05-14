---
name: mirko-extract
description: Extract full-text EPUBs from books open in the Mirko e-lending reader (elaenutus.mirko.ee). Uses Chrome CDP to read content page-by-page from the epub.js iframe renderer, deduplicates identical pages, preserves formatting, and builds a clean .epub file. Use when a book is already open at https://elaenutus.mirko.ee/et/reading/* in Chrome.
---

# Mirko E-Book Extractor

Extract any book from the **Mirko e-lending reader** (Eesti Raamatukogu Võrgu) into a properly formatted `.epub` file.

## Prerequisites

1. **Chrome** running with remote debugging enabled (`chrome://inspect/#remote-debug` → toggle on)
2. The **book is already open** in Chrome at `https://elaenutus.mirko.ee/et/reading/<id>`
3. **chrome-cdp skill** available (at `~/.pi/agent/git/github.com/pasky/chrome-cdp-skill/skills/chrome-cdp/`)

## How It Works

The Mirko reader uses **epub.js**, which renders each "page" inside an `<iframe>`. The reader's page slider shows 1–N pages, but many are duplicates (same HTML content split across multiple page numbers). The extractor:

1. Auto-navigates to page 1 if needed (clicks "Eelmine leht" in a loop)
2. Walks every page via CDP, clicking "Järgmine leht" (next page)
3. Extracts blob images as separate JPEG files (avoids bloating the HTML round-trip)
4. Extracts raw HTML from the iframe's `<body>`
5. Deduplicates by MD5 hash of stripped HTML
6. Collects unique pages + metadata, then builds an EPUB with:
   - Original CSS classes preserved (`h1.vahekas-nr`, `p.Lepis_sis`, `span.ITALIC`, etc.)
   - Auto-detected TOC from chapter headings
   - Full auto-detected metadata (title, author, ISBN, publisher)
   - Optional cover image

## Step-by-Step Extraction

### Step 1: Find the target tab

```bash
CDP="$HOME/.pi/agent/git/github.com/pasky/chrome-cdp-skill/skills/chrome-cdp"
node "$CDP/scripts/cdp.mjs" list
```

Look for the tab matching `elaenutus.mirko.ee/et/reading/`. Copy its **target ID prefix** (e.g., `9DEB75F1`).

### Step 2: Run the extraction script

```bash
python3 <skill-dir>/extract_mirko.py --target <TARGET_ID_FROM_STEP_1>
# or with env var:
TARGET=<TARGET_ID> python3 <skill-dir>/extract_mirko.py
# or with custom output:
python3 <skill-dir>/extract_mirko.py --target <TARGET_ID> --output-dir ./my_book
```

The script automatically navigates to page 1 — you don't need to do it manually.

Progress is written in real time to **`<output_dir>/extraction.log`** so you can `tail -f` it.

This takes ~2 minutes for a typical 72-page reader (~57 unique content pages).

### Step 3: Inspect extracted data

```bash
# Check what we got
ls ./epub_pages/*.html | wc -l

# Tail the extraction log
tail -20 ./epub_pages/extraction.log

# Look for chapter headings (shows structure)
grep -h 'vahekas-nr' ./epub_pages/*.html | sed 's/<[^>]*>//g'

# Check detected metadata
cat ./epub_pages/metadata.json

# Check first and last pages for completeness
head -5 ./epub_pages/page_*.html | head -30
tail -5 $(ls ./epub_pages/page_*.html | tail -1) | head -20
```

### Step 4: Build the EPUB

```bash
python3 <skill-dir>/build_epub.py \
  --output /path/to/output.epub \
  --cover /path/to/cover.webp        # optional
```

Metadata (title, author, ISBN, publisher) is auto-detected from the extracted pages.
Override any field via CLI flags (`--title`, `--author`, `--isbn`, `--publisher`, `--lang`).

## Output Artifacts

| File | Description |
|------|-------------|
| `epub_pages/page_N.html` | Unique page HTML (N = reader page number) |
| `epub_pages/page_N.txt` | Plain-text version (for dedup) |
| `epub_pages/images/img_NNN.jpg` | Extracted images as JPEG |
| `epub_pages/metadata.json` | Book title scraped from Mirko UI |
| `epub_pages/extraction.log` | Per-page progress log |

## The Build Script (`build_epub.py`)

Key features:
- Reads all `page_*.html` files from `./epub_pages/` in numerical order
- Cleans blob: URLs (non-portable) and empty SVG image containers
- Wraps each page as an XHTML chapter with embedded CSS
- Auto-detects `h1.vahekas-nr` headings for TOC entries
- **Auto-detects metadata** from copyright/imprint pages (author, ISBN, publisher) + reads title from `metadata.json`
- Accepts optional cover image (WebP → JPEG conversion via Pillow)
- Produces a valid EPUB3 with NCX navigation

### Dependencies

```bash
pip3 install --break-system-packages ebooklib pillow lxml
```

## Tips & Gotchas

| Issue | Solution |
|-------|----------|
| Page 1 is an SVG image (cover) | Script strips it; provide cover separately with `--cover` |
| Many duplicate pages | Normal — epub.js splits content across multiple page numbers; dedup handles it |
| Not on page 1 when starting | Script auto-navigates back by clicking "Eelmine leht" |
| Content language varies | Override with `--lang et` (default: Estonian) |
| Reader timed out / daemon died | Re-run `list` to reconnect; may need user to re-approve debugging |
| Cover image available as .webp | Script converts to JPEG automatically |
| Extraction seems slow/stuck | Check `extraction.log`; images are now extracted separately so this shouldn't happen |

## Typical Output

For a ~300-page novel expect:
- **135 reader pages** visited → **35–45 unique chapters**
- **EPUB size**: 500 KB – 3 MB (depending on images)
- **TOC**: 30–40 chapter/section entries auto-detected from headings
- **Metadata**: title, author, ISBN, publisher all filled in automatically
