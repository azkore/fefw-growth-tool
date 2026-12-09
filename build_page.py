"""Assemble growth-tool.html: one self-contained page with the game data, the zstd
decoder (fzstd, MIT) and app.js inlined, so it opens from disk with no server.

Usage: build_page.py <fzstd umd/index.js>
"""
import hashlib
import sys
from pathlib import Path

here = Path(__file__).resolve().parent
fzstd = Path(sys.argv[1]).read_text(encoding="utf-8")
data = (here / "growth-data.json").read_text(encoding="utf-8")
app = (here / "app.js").read_text(encoding="utf-8")
turam = (here / "turam-data.js").read_text(encoding="utf-8")
# fzstd is MIT-licensed; its notice travels with the copy embedded in the page.
fzstd_notice = (here / "fzstd-LICENSE").read_text(encoding="utf-8").replace("*/", "* /")
# Any change to the code or data gets a new version, so the page's cache of parsed
# saves is never reused across builds that might read saves differently.
version = hashlib.sha256((app + data).encode("utf-8")).hexdigest()[:16]

page = f"""<!doctype html>
<!-- Fortune's Weave growth tool, https://github.com/azkore/fefw-growth-tool, GPL-3.0-or-later -->
<html lang="en"><head><meta charset="utf-8"><title>Fortune's Weave growth tool</title>
<style>
body {{ font: 14px system-ui, sans-serif; margin: 16px; color: #222; background: #fafaf7; }}
table {{ border-collapse: collapse; margin: 6px 0; }}
th, td {{ border: 1px solid #ddd; padding: 3px 7px; text-align: right; }}
th {{ background: #eee; }}
td:first-child, td:nth-child(2) {{ text-align: left; }}
tr.unit {{ cursor: pointer; }}
tr.unit:hover {{ background: #f0f0ff; }}
tr.selected {{ background: #dde6ff; }}
tr.exam td {{ color: #777; font-style: italic; }}
td.up {{ background: #e3f6e3; }}
td.up2 {{ background: #b9e8b9; font-weight: bold; }}
td.dice-up {{ background: #b9e8b9; }}
td.dice-no {{ background: #f2c4c4; }}
tr.past td.dice-up, tr.past td.dice-no {{ opacity: 0.75; }}
b.pct {{ padding: 0 6px; border-radius: 3px; }}
td.source {{ text-align: left; max-width: 34em; }}
p.overall {{ font-size: 1.2em; }}
tr.past td {{ color: #777; }}
tr.past td.up {{ background: #eef5ee; }}
tr.past td.up2 {{ background: #d6eed6; }}
tr.now td {{ background: #eef; font-weight: bold; text-align: left; }}
tr.assumed td.source, tr.ambiguous td.source {{ color: #8a5a00; }}
tr.inferred td.source, tr.seen td.source {{ color: #2a6a2a; }}
tr.user td.source {{ color: #2a4a9a; }}
span.source.assumed, span.source.earliest {{ color: #8a5a00; }}
span.source.seen, span.source.data, tr.data td.source {{ color: #2a6a2a; }}
span.source.user {{ color: #2a4a9a; }}
section {{ margin: 10px 0; }}
h2 {{ margin: 12px 0 6px; }}
h3 {{ margin: 6px 0; }}
h3 label, h3 select {{ font-weight: normal; font-size: 14px; }}
h3 label:first-of-type {{ margin-left: 14px; }}
p {{ margin: 4px 0; }}
label {{ margin-right: 10px; white-space: nowrap; }}
input[type=number] {{ width: 4.2em; }}
/* Keep the class picker out of table flow and scroll only its result list. */
.job-trigger {{ min-width: 13em; display: flex; justify-content: space-between; gap: .75em; text-align: left; }}
#job-picker {{ position: fixed; inset: auto; margin: 0; width: min(25rem, calc(100vw - 12px)); box-sizing: border-box;
  padding: 8px; border: 1px solid #9a9bad; border-radius: 6px; background: #fafaf7; color: #222; box-shadow: 0 4px 16px #0002; }}
#job-picker:popover-open {{ display: flex; flex-direction: column; gap: 6px; }}
.job-heading {{ display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px; }}
.job-heading label {{ margin: 0; }}
#job-search {{ padding: 5px 7px; font: inherit; }}
.job-tiers {{ display: flex; flex-wrap: wrap; gap: 4px; }}
.job-tiers [aria-pressed=true] {{ background: #dde6ff; border-color: #7a8eb7; }}
#job-results {{ min-height: 0; overflow-y: auto; }}
.job-group h4 {{ margin: 0; padding: 4px 7px; font-size: .9em; background: #eee; }}
.job-group button {{ display: flex; justify-content: space-between; gap: 6px; width: 100%; padding: 5px 7px;
  border: 0; background: transparent; color: inherit; text-align: left; font: inherit; cursor: pointer; }}
.job-group button[aria-current] {{ background: #dde6ff; }}
.job-group button:hover, .job-group button:focus-visible {{ background: #edf1ff; outline-offset: -2px; }}
.job-group small {{ color: #666; }}
.hint {{ color: #666; }}
.warn {{ color: #8a5a00; background: #fff4dc; padding: 4px 8px; display: inline-block; margin: 2px 0; }}
</style></head><body>
<h1>Fortune's Weave growth tool</h1>
<p><button id="pickFolder">Choose folder…</button> <span id="reopen"></span>
<label id="fallback" hidden>Choose a folder: <input type="file" id="openFolder" webkitdirectory></label>
<span class="hint">— or drag a folder or save files onto this page.</span></p>
<p class="hint">A folder can be one save slot or a whole archive of slots: every save in it adds history, and the newest <code>Auto</code> is the current save. Files are only read in this browser, never uploaded.</p>
<p><span id="file" class="hint"></span> <button id="reread" hidden>Reread everything</button></p>
<div id="units"></div>
<div id="unit"></div>
<script>/* fzstd (https://github.com/101arrowz/fzstd)
{fzstd_notice}*/
{fzstd}</script>
<script>window.GROWTH_DATA = {data}; window.TOOL_VERSION = "{version}";</script>
<script>{turam}</script>
<script>{app}</script>
</body></html>
"""
(here / "growth-tool.html").write_text(page, encoding="utf-8")
print(f"{len(page)} bytes -> {here / 'growth-tool.html'}")
