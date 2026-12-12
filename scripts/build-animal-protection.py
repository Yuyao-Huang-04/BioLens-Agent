"""Rebuild the local official animal-list snapshot. Requires Poppler's pdftotext."""
import hashlib
import html
import json
import re
import subprocess
import tempfile
import urllib.request
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NATIONAL = "https://lhsr.sh.gov.cn/gjzdbhysdwml/"
SANYOU = "https://www.forestry.gov.cn/u/cms/www/202605/19143215z39s.pdf"


def build(national_bytes, sanyou_bytes):
    document = national_bytes.decode("utf-8-sig")
    national = []
    for row in re.findall(r"<tr\b[^>]*>(.*?)</tr>", document, re.S | re.I):
        cells = [html.unescape(re.sub(r"<[^>]+>", " ", cell)) for cell in
                 re.findall(r"<td\b[^>]*>(.*?)</td>", row, re.S | re.I)]
        cells = [re.sub(r"\s+", " ", cell).strip() for cell in cells]
        if len(cells) == 5 and cells[4] in ("Ⅰ级", "Ⅱ级"):
            national.append({"name": cells[2], "common_name": cells[1],
                             "level": "国家一级" if cells[4] == "Ⅰ级" else "国家二级"})
    with tempfile.TemporaryDirectory() as directory:
        pdf = Path(directory) / "sanyou.pdf"
        pdf.write_bytes(sanyou_bytes)
        raw = subprocess.check_output(["pdftotext", "-raw", "-enc", "UTF-8", str(pdf), "-"]).decode("utf-8")
    # Rows can wrap Latin names/notes over multiple lines. Headings and footers
    # are removed before joining each numbered row; no OCR or model guesses.
    blocks = re.split(r"(?m)^\s*\d+\s+(?=[\u3400-\u9fff])", raw)[1:]
    sanyou = []
    for block in blocks:
        block = re.sub(r"第\s*\d+\s*页\s*共\s*\d+\s*页", "", block)
        # Some wrapped PDF rows split the primary genus before an inline synonym
        # note such as "原名西藏树蜥 Calotes kingdonwardi" with the epithet on the next line.
        wrapped_synonym = re.search(
            r"([A-Z][a-z]+)\s+原名[\u3400-\u9fff\s]+?[A-Z][a-z]+\s+([a-z][a-z-]+)",
            block,
        )
        if wrapped_synonym:
            name = f"{wrapped_synonym[1]} {wrapped_synonym[2]}"
            common = re.sub(r"\s+", "", block[:wrapped_synonym.start()])
        else:
            match = re.search(r"([A-Z][a-z]+)\s+([a-z][a-z-]+)", block)
            if not match:
                raise ValueError(f"Unparsed numbered row: {block[:100]!r}")
            name = f"{match[1]} {match[2]}"
            common = re.sub(r"\s+", "", block[:match.start()])
        if re.search(r"[A-Za-z]", common):
            raise ValueError(f"Unexpected Latin text in common_name: {common!r} ({name})")
        sanyou.append({"name": name, "common_name": common,
                       "scope_note": "仅限野外种群" if "仅限野外种群" in block else ""})
    # Fail on incomplete downloads or unexpected list layouts.
    if len(national) < 980 or len(sanyou) != 1924 or len({row["name"] for row in sanyou}) != 1924:
        raise ValueError(f"Unexpected list counts: national={len(national)}, sanyou={len(sanyou)}")
    return {"retrieved_at": date.today().isoformat(), "sources": {
        "national": {"url": NATIONAL, "title": "国家重点保护野生动物名录（2021年，政府公开表格）", "sha256": hashlib.sha256(national_bytes).hexdigest()},
        "sanyou": {"url": SANYOU, "title": "有重要生态、科学、社会价值的陆生野生动物名录（2023年）", "sha256": hashlib.sha256(sanyou_bytes).hexdigest()},
    }, "national": national, "sanyou": sanyou}


if __name__ == "__main__":
    data = build(urllib.request.urlopen(NATIONAL, timeout=30).read(), urllib.request.urlopen(SANYOU, timeout=30).read())
    destination = ROOT / "lib" / "data" / "animal-protection.json"
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {len(data['national'])} national and {len(data['sanyou'])} sanyou records.")
