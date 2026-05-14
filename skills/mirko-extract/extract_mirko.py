#!/usr/bin/env python3
"""Extract all pages from a Mirko e-lending reader (epub.js) into HTML files.

Prerequisites:
  - Chrome open with remote debugging enabled
  - Book open at elaenutus.mirko.ee/et/reading/*, navigated to page 1
  - chrome-cdp skill available at ~/.pi/agent/git/github.com/pasky/chrome-cdp-skill/

Usage:
  python3 extract_mirko.py --target 9DEB75F1
  python3 extract_mirko.py --target 9DEB75F1 --output-dir /tmp/my_book

Output:
  <output_dir>/page_N.html   — unique page HTML
  <output_dir>/page_N.txt    — plain text (for dedup)
  <output_dir>/images/       — extracted images
"""

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time


CDP_SCRIPT = os.path.join(
    os.path.expanduser("~"),
    ".pi", "agent", "git", "github.com", "pasky",
    "chrome-cdp-skill", "skills", "chrome-cdp", "scripts", "cdp.mjs",
)


def cdp_eval(target: str, js: str, timeout: int = 30) -> str:
    """Evaluate JS via Chrome CDP and return stdout stripped."""
    result = subprocess.run(
        ["node", CDP_SCRIPT, "eval", target, js],
        capture_output=True, text=True, timeout=timeout,
    )
    return result.stdout.strip()


def cdp_click(target: str, selector: str) -> None:
    """Click an element via Chrome CDP."""
    subprocess.run(
        ["node", CDP_SCRIPT, "click", target, selector],
        capture_output=True, text=True, timeout=10,
    )


# ── JS snippets ────────────────────────────────────────────────────────
# Using double-quotes for JS strings; inner double-quotes escaped for
# cases where JS string literals need them.

JS_GET_PAGE_COUNT = (
    'document.querySelector("input[type=range]").max'
)

JS_CHECK_BLOBS = (
    '(function(){'
    'var i=document.querySelector("iframe");'
    'if(!i)return 0;'
    'return i.contentDocument.querySelectorAll("img[src^=\'blob:\']").length})()'
)

# Convert blob:-URL images to JPEG, store ONLY the base64 payload in
# window.__mirko_imgs[]. Does NOT touch im.src so the HTML stays lean.
JS_CONVERT_BLOBS_JPEG = (
    '(function(){'
    'var i=document.querySelector("iframe");'
    'if(!i)return"NO_IFRAME";'
    'var is=i.contentDocument.querySelectorAll("img[src^=\'blob:\']");'
    'window.__mirko_imgs=[];'
    'var c=0;'
    'is.forEach(function(im){'
    'try{'
    'var cv=document.createElement("canvas");'
    'cv.width=im.naturalWidth||im.width;'
    'cv.height=im.naturalHeight||im.height;'
    'cv.getContext("2d").drawImage(im,0,0);'
    'var url=cv.toDataURL("image/jpeg",0.85);'
    'window.__mirko_imgs.push(url.split(",")[1]);'
    'c++'
    '}catch(e){}});'
    'return"converted:"+c})()'
)

JS_FETCH_BLOBS = (
    '(function(){'
    'if(typeof window.__mirko_imgs==="undefined")return"[]";'
    'return JSON.stringify(window.__mirko_imgs)})()'
)

JS_EXTRACT_HTML = (
    '(function(){'
    'var i=document.querySelector("iframe");'
    'if(!i)return"NO_IFRAME";'
    'return i.contentDocument.body.innerHTML})()'
)

JS_GET_TITLE = (
    "(function(){"
    "var el=document.querySelector('.book-title');"
    "return el?el.innerText.trim():''})()"
)


def save_blob_images(b64_list: list, images_dir: str, img_offset: int) -> int:
    """Save base64-encoded JPEG images to disk. Returns count saved."""
    count = 0
    for idx, b64_data in enumerate(b64_list):
        if not b64_data or b64_data.startswith("ERR:"):
            continue
        img_idx = img_offset + count + 1
        filename = f"img_{img_idx:03d}.jpg"
        filepath = os.path.join(images_dir, filename)
        try:
            with open(filepath, "wb") as f:
                f.write(base64.b64decode(b64_data))
            count += 1
        except Exception:
            continue
    return count


def strip_html_to_text(html: str) -> str:
    """Rough HTML-to-text: strip tags, collapse whitespace."""
    text = re.sub(r"<[^>]+>", " ", html)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def smart_dedup(output_dir: str) -> int:
    """Remove pages whose text is fully contained in a longer sibling page.

    If page A's text is a substring of page B's text, and B is >10% longer,
    remove page A. Returns count of removed pages.
    """
    # Collect all page files in order
    page_files = sorted(
        (f for f in os.listdir(output_dir) if re.match(r"page_\d+\.html$", f)),
        key=lambda f: int(re.match(r"page_(\d+)\.html$", f).group(1)),
    )

    pages = []
    for pf in page_files:
        html_path = os.path.join(output_dir, pf)
        txt_path = os.path.join(output_dir, pf.replace(".html", ".txt"))
        if not os.path.exists(txt_path):
            continue
        with open(txt_path, "r", encoding="utf-8") as f:
            text = f.read().strip()
        if len(text) < 20:
            continue
        pages.append({"html": html_path, "txt": txt_path, "text": text, "name": pf})

    to_remove: set[str] = set()
    removed = 0

    for i, pi in enumerate(pages):
        if pi["html"] in to_remove:
            continue
        for j in range(i + 1, len(pages)):
            pj = pages[j]
            if pj["html"] in to_remove:
                continue
            # Check if i is contained in j
            if pi["text"] in pj["text"] and len(pj["text"]) > len(pi["text"]) * 1.1:
                to_remove.add(pi["html"])
                log(f"  DROP {pi['name']} ({len(pi['text'])} chars): "
                      f"contained in {pj['name']} ({len(pj['text'])} chars)")
                removed += 1
                break
            # Check if j is contained in i
            if pj["text"] in pi["text"] and len(pi["text"]) > len(pj["text"]) * 1.1:
                to_remove.add(pj["html"])
                log(f"  DROP {pj['name']} ({len(pj['text'])} chars): "
                      f"contained in {pi['name']} ({len(pi['text'])} chars)")
                removed += 1

    for path in to_remove:
        os.remove(path)
        txt = path.replace(".html", ".txt")
        if os.path.exists(txt):
            os.remove(txt)

    return removed


def main():
    parser = argparse.ArgumentParser(
        description="Extract pages from Mirko e-lending reader"
    )
    parser.add_argument(
        "--target", "-t",
        default=os.environ.get("TARGET", ""),
        help="Chrome tab target ID (or set TARGET env var)",
    )
    parser.add_argument(
        "--output-dir", "-o",
        default=os.path.join(os.getcwd(), "epub_pages"),
        help="Output directory (default: ./epub_pages)",
    )
    args = parser.parse_args()

    target = args.target
    if not target:
        print("ERROR: Set --target or TARGET env var to the Chrome tab ID.", file=sys.stderr)
        print("Example: python3 extract_mirko.py --target 9DEB75F1", file=sys.stderr)
        sys.exit(1)

    output_dir = args.output_dir
    images_dir = os.path.join(output_dir, "images")

    # Prepare output directory
    if os.path.exists(output_dir):
        shutil.rmtree(output_dir)
    os.makedirs(images_dir, exist_ok=True)

    # Log file for real-time progress tracking
    log_path = os.path.join(output_dir, "extraction.log")

    def log(msg: str) -> None:
        print(msg, flush=True)
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(msg + "\n")

    # Get total pages
    total_str = cdp_eval(target, JS_GET_PAGE_COUNT)
    try:
        total = int(total_str)
    except ValueError:
        print(f"ERROR: Could not determine page count (got: {total_str!r})", file=sys.stderr)
        sys.exit(1)

    log(f"Total pages: {total}")
    log(f"Output dir:  {output_dir}")

    # Auto-navigate to page 1 if not already there
    current_page = 0
    try:
        current_page_str = cdp_eval(target, (
            'document.querySelector("input[type=range]").value'
        ))
        current_page = int(current_page_str) if current_page_str.isdigit() else 0
    except Exception:
        pass

    if current_page > 1:
        log(f"Currently on page {current_page}, navigating to page 1...")
        for _ in range(current_page - 1):
            cdp_click(target, 'button[aria-label="Eelmine leht"]')
            time.sleep(0.4)
        # Verify we made it
        try:
            final_str = cdp_eval(target, (
                'document.querySelector("input[type=range]").value'
            ))
            log(f"Starting from page {final_str}")
        except Exception:
            log("Warning: could not verify page position")
    else:
        log("Starting from page 1")
    log("")

    unique = 0
    last_hash = ""
    dupe_run = 0
    img_idx = 0

    # Grab book title from Mirko reader UI (outside iframe)
    book_title = ""
    try:
        book_title = cdp_eval(target, JS_GET_TITLE)
        if book_title:
            meta_path = os.path.join(output_dir, "metadata.json")
            with open(meta_path, "w", encoding="utf-8") as f:
                json.dump({"title": book_title}, f, ensure_ascii=False)
            log(f"Book title: {book_title}")
    except Exception:
        pass

    for page in range(1, total + 1):
        # 1. Check for blob images on this page
        has_blobs = False
        try:
            blob_count_str = cdp_eval(target, JS_CHECK_BLOBS)
            if blob_count_str and blob_count_str.isdigit() and int(blob_count_str) > 0:
                has_blobs = True
        except Exception:
            pass

        # 2. If blobs present, convert to JPEG and stash base64 in window.__mirko_imgs[]
        if has_blobs:
            try:
                cdp_eval(target, JS_CONVERT_BLOBS_JPEG, timeout=30)
            except Exception:
                pass

        # 3. Extract HTML from iframe (lean — no inline base64 bloat)
        html = ""
        try:
            html = cdp_eval(target, JS_EXTRACT_HTML)
        except Exception:
            html = "NO_IFRAME"

        # 4. Deduplicate by hash (on raw HTML structure)
        if not html or html == "NO_IFRAME":
            log(f"Page {page:3d}: ERROR - no content")
        else:
            stripped = re.sub(r"\s+", "", html)
            h = hashlib.md5(stripped.encode()).hexdigest()
            if h == last_hash:
                dupe_run += 1
                log(f"Page {page:3d}: DUPLICATE (run={dupe_run})")
            else:
                unique += 1
                dupe_run = 0

                # 5. Save blob images separately (retrieved from window.__mirko_imgs[])
                #    and patch HTML src="blob:..." → src="img_NNN.jpg"
                if has_blobs:
                    try:
                        blobs_json = cdp_eval(target, JS_FETCH_BLOBS)
                        b64_list = json.loads(blobs_json) if blobs_json else []
                        n_saved = save_blob_images(b64_list, images_dir, img_idx)
                        if n_saved:
                            # Replace blob: URLs in HTML with local filenames
                            blob_urls = re.findall(r'src="(blob:[^"]+)"', html)
                            for i, blob_url in enumerate(blob_urls):
                                if i < n_saved:
                                    fname = f"img_{img_idx + i + 1:03d}.jpg"
                                    html = html.replace(f'src="{blob_url}"', f'src="{fname}"')
                            log(f"           ^-- saved & patched {n_saved} image(s)")
                        img_idx += n_saved
                    except (json.JSONDecodeError, TypeError, Exception):
                        pass

                # 6. Write page files
                html_path = os.path.join(output_dir, f"page_{page}.html")
                txt_path = os.path.join(output_dir, f"page_{page}.txt")
                with open(html_path, "w", encoding="utf-8") as f:
                    f.write(html + "\n")
                text = strip_html_to_text(html)
                with open(txt_path, "w", encoding="utf-8") as f:
                    f.write(text)
                size = os.path.getsize(html_path)
                log(f"Page {page:3d}: UNIQUE #{unique} ({size} bytes)")
            last_hash = h

        # 7. Navigate to next page
        if page < total:
            cdp_click(target, 'button[aria-label="Järgmine leht"]')
            time.sleep(0.8)

    # Summary
    log("")
    log("=== EXTRACTION DONE ===")
    log(f"Unique pages saved: {unique} / {total} visited")

    image_files = [f for f in os.listdir(images_dir) if f.startswith("img_")]
    log(f"Images captured:    {len(image_files)}")
    log(f"Output directory:   {output_dir}")
    log(f"Log file:          {log_path}")

    # Smart dedup
    log("")
    log("Running smart dedup (text containment)...")
    removed = smart_dedup(output_dir)
    log(f"Smart dedup removed {removed} subsumed pages")

    remaining = len([f for f in os.listdir(output_dir) if re.match(r"page_\d+\.html$", f)])
    log(f"Final page count: {remaining}")


if __name__ == "__main__":
    main()
