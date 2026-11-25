import re, sys, zipfile, xml.etree.ElementTree as ET

path = r"C:\Users\121\Desktop\VS code插件 初版\AI Agent 的“长期记忆.docx"
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"

with zipfile.ZipFile(path) as z:
    xml = z.read("word/document.xml").decode("utf-8")

root = ET.fromstring(xml)
body = root.find(W+"body")

def para_text(p):
    parts = []
    for node in p.iter():
        tag = node.tag
        if tag == W+"t":
            parts.append(node.text or "")
        elif tag == W+"tab":
            parts.append("\t")
        elif tag in (W+"br", W+"cr"):
            parts.append("\n")
    return "".join(parts)

lines = []
def walk(el, indent=0):
    for child in el:
        if child.tag == W+"p":
            style = ""
            pPr = child.find(W+"pPr")
            if pPr is not None:
                ps = pPr.find(W+"pStyle")
                if ps is not None:
                    style = ps.get(W+"val") or ""
            txt = para_text(child)
            prefix = ""
            if style.startswith("Heading") or style.startswith("heading"):
                lvl = re.sub(r"[^0-9]", "", style) or "1"
                prefix = "#"*int(lvl) + " "
                lines.append("")
                lines.append(prefix + txt)
            else:
                lines.append(txt)
        elif child.tag == W+"tbl":
            lines.append("")
            lines.append("[TABLE]")
            for tr in child.findall(W+"tr"):
                cells = []
                for tc in tr.findall(W+"tc"):
                    ct = " ".join(para_text(p) for p in tc.findall(W+"p"))
                    cells.append(ct.strip())
                lines.append(" | ".join(cells))
            lines.append("[/TABLE]")
            lines.append("")
        else:
            walk(child, indent)

walk(body)
out = "\n".join(lines)
out = re.sub(r"\n{4,}", "\n\n\n", out)
sys.stdout.reconfigure(encoding="utf-8")
print(out)
