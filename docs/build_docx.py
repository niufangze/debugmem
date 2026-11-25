"""
把 docs/05-项目书.md 转成可提交/可打印的 .docx（Word 文档）。

为什么手写 OOXML 而不是用 python-docx：
  1. 本机 pip 装包超时（网络），不引入不可控依赖；
  2. .docx 本质就是「一组 XML 打成的 zip」，手写完全可控，且**零依赖**——
     和项目本身"零运行时依赖"的做法一致。

支持的项目书 Markdown 子集：
  标题（## / ###）、段落、无序列表（-）、引用（>）、水平线（---）、
  表格（| a | b |）、代码块（```）、行内 **粗体** 与 `代码`。

生成物包含：封面页、自动更新型目录（TOC 域）、页脚页码、A4 页面与中文字体设置。
目录是 Word 域：在 Word 里按 Ctrl+A 再 F9（或右键"更新域"）即可生成带页码的目录。
"""
import os
import re
import sys
import zipfile
from xml.sax.saxutils import escape

# Windows 控制台默认 GBK，打印 ✔/✘ 会 UnicodeEncodeError（踩过）。
# 强制 UTF-8 输出，避免"验证脚本自己先崩在日志上"。
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "docs", "05-项目书.md")
OUT = os.path.join(ROOT, "docs", "DebugMem-项目书.docx")

TITLE = "DebugMem 项目书"
SUBTITLE = "把修 bug 的经验攒下来，下次直接用 —— 一个 Python 调试记忆型 VS Code 扩展"
META = ["版本 v1.0", "2026-11-22", "四层记忆架构 · Python 全量报错 · 本地优先零遥测"]


# —————————————————— XML 片段 ——————————————————
def run(text, bold=False, mono=False, color=None, size=None):
    """
    一个文本 run。

    ⚠ 子元素顺序必须符合 OOXML schema（rFonts → b → i → color → sz → szCs → shd），
    否则 Word 可能提示"内容有问题"。手写 XML 没有编译器把关，顺序只能靠自觉。
    """
    props = []
    if mono:
        props.append('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Consolas"/>')
    if bold:
        props.append("<w:b/>")
    if color:
        props.append(f'<w:color w:val="{color}"/>')
    if size:
        props.append(f'<w:sz w:val="{size}"/><w:szCs w:val="{size}"/>')
    if mono:
        # shd 必须排在 sz/szCs 之后
        props.append('<w:shd w:val="clear" w:fill="F2F2F2"/>')
    rpr = f"<w:rPr>{''.join(props)}</w:rPr>" if props else ""
    return f'<w:r>{rpr}<w:t xml:space="preserve">{escape(text)}</w:t></w:r>'


INLINE = re.compile(r"(\*\*.+?\*\*|`[^`]+`)")


def inline_runs(text, base_bold=False, color=None):
    """
    拆行内 **粗体** 与 `代码`。

    ⚠ 粗体内部必须**递归**处理：`**带反引号的片段**`（粗体套行内代码）很常见。
    早期版本只剥外层 ** 就当纯文本，结果反引号原样留进文档（实测残留 6 处）。
    """
    out = []
    for part in INLINE.split(text):
        if not part:
            continue
        if part.startswith("**") and part.endswith("**") and len(part) > 4:
            out.append(inline_runs(part[2:-2], base_bold=True, color=color))
        elif part.startswith("`") and part.endswith("`") and len(part) > 2:
            out.append(run(part[1:-1], mono=True, bold=base_bold, color=color))
        else:
            out.append(run(part, bold=base_bold, color=color))
    return "".join(out)


def para(content, style=None, align=None, indent=None, spacing=None, border=False):
    """
    段落。

    ⚠ 子元素顺序同样受 schema 约束：
      pStyle → pBdr → spacing → ind → jc
    （顺序错了 Word 可能报"内容有问题"，而手写 XML 没人帮你查。）
    """
    ppr = []
    if style:
        ppr.append(f'<w:pStyle w:val="{style}"/>')
    if border:
        ppr.append('<w:pBdr><w:bottom w:val="single" w:sz="6" w:color="C9D3E0"/></w:pBdr>')
    if spacing:
        ppr.append(spacing)
    if indent:
        ppr.append(f'<w:ind w:left="{indent}"/>')
    if align:
        ppr.append(f'<w:jc w:val="{align}"/>')
    p = f"<w:pPr>{''.join(ppr)}</w:pPr>" if ppr else ""
    return f"<w:p>{p}{content}</w:p>"


def heading(text, level):
    style = {2: "Heading1", 3: "Heading2", 4: "Heading3"}.get(level, "Heading3")
    return para(inline_runs(text), style=style)


def bullet(text):
    return para(run("• ") + inline_runs(text), indent="420", spacing='<w:spacing w:before="20" w:after="20"/>')


def numbered(text):
    return para(inline_runs(text), indent="420", spacing='<w:spacing w:before="20" w:after="20"/>')


def quote(lines):
    inner = " ".join(l.lstrip("> ").strip() for l in lines if l.strip())
    return para(inline_runs(inner), style="Quote")


def code_block(lines):
    out = []
    for i, line in enumerate(lines):
        out.append(
            para(
                run(line if line else " ", mono=True, size="18"),
                style="Code",
            )
        )
    return "".join(out) if out else para(run(" ", mono=True))


def table(rows):
    """rows: [[cell,...], ...]；第一行是表头"""
    if not rows:
        return ""
    cols = max(len(r) for r in rows)
    # 按内容长度粗算列宽（总 5000 = 100%）
    weights = []
    for c in range(cols):
        w = 3
        for r in rows:
            if c < len(r):
                w = max(w, min(28, len(r[c]) + 2))
        weights.append(w)
    total = sum(weights)
    widths = [int(5000 * w / total) for w in weights]

    borders = (
        "<w:tblBorders>"
        + "".join(
            f'<w:{side} w:val="single" w:sz="4" w:space="0" w:color="BFCBDA"/>'
            for side in ("top", "left", "bottom", "right", "insideH", "insideV")
        )
        + "</w:tblBorders>"
    )
    grid = "".join(f'<w:gridCol w:w="{int(w * 9060 / 5000)}"/>' for w in widths)
    xml = [
        "<w:tbl>",
        # tblPr 子元素顺序：tblW → tblBorders → tblLayout → tblCellMar
        f'<w:tblPr><w:tblW w:type="pct" w:w="5000"/>{borders}'
        '<w:tblLayout w:type="fixed"/>'
        '<w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:left w:w="80" w:type="dxa"/>'
        '<w:bottom w:w="40" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr>',
        f"<w:tblGrid>{grid}</w:tblGrid>",
    ]
    for ri, row in enumerate(rows):
        is_head = ri == 0
        trpr = "<w:trPr><w:tblHeader/></w:trPr>" if is_head else ""
        xml.append(f"<w:tr>{trpr}")
        for ci in range(cols):
            cell = row[ci] if ci < len(row) else ""
            shd = '<w:shd w:val="clear" w:fill="EAF0F8"/>' if is_head else ""
            tcpr = f'<w:tcPr><w:tcW w:w="{int(widths[ci] * 9060 / 5000)}" w:type="dxa"/>{shd}</w:tcPr>'
            body = inline_runs(cell, base_bold=is_head)
            xml.append(
                f"<w:tc>{tcpr}"
                f'<w:p><w:pPr><w:spacing w:before="20" w:after="20"/></w:pPr>{body}</w:p>'
                f"</w:tc>"
            )
        xml.append("</w:tr>")
    xml.append("</w:tbl>")
    # 表后留一点空，避免与下文粘连
    xml.append(para(run("", size="10")))
    return "".join(xml)


# —————————————————— Markdown 解析 ——————————————————
def split_cells(line):
    """
    切表格单元格。

    ⚠ 必须尊重反斜杠转义的 `\\|`：Markdown 表格里写行内代码时，
    内容中的竖线要转义（如 `身份\\|函数\\|路径桶`）。若直接按 | 硬切，
    会把一段行内代码劈成两个单元格，反引号就变成未闭合的残留（实测踩过）。
    """
    s = line.strip().replace("\\|", "\x00")
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|"):
        s = s[:-1]
    return [c.replace("\x00", "|").strip() for c in s.split("|")]


def parse(md):
    lines = md.split("\n")
    body = []
    i = 0
    seen_title = False
    while i < len(lines):
        start_i = i
        line = lines[i]
        stripped = line.strip()

        # 代码块
        if stripped.startswith("```"):
            i += 1
            block = []
            while i < len(lines) and not lines[i].strip().startswith("```"):
                block.append(lines[i].rstrip())
                i += 1
            i += 1
            body.append(code_block(block))
            continue

        # 表格
        if stripped.startswith("|") and i + 1 < len(lines) and re.match(r"^\|[\s:\-|]+\|$", lines[i + 1].strip()):
            rows = []
            rows.append(split_cells(stripped))
            i += 2
            while i < len(lines) and lines[i].strip().startswith("|"):
                rows.append(split_cells(lines[i]))
                i += 1
            body.append(table(rows))
            continue

        # 标题
        m = re.match(r"^(#{1,4})\s+(.*)$", stripped)
        if m:
            level = len(m.group(1))
            text = m.group(2).strip()
            if level == 1 and not seen_title:
                seen_title = True  # 文档标题已在封面呈现，正文不再重复
                i += 1
                continue
            body.append(heading(text, max(2, level)))
            i += 1
            continue

        # 水平线
        if re.match(r"^-{3,}$", stripped):
            body.append(para(run(""), border=True))
            i += 1
            continue

        # 引用块（连续行合并）
        if stripped.startswith(">"):
            block = []
            while i < len(lines) and lines[i].strip().startswith(">"):
                block.append(lines[i])
                i += 1
            body.append(quote(block))
            continue

        # 列表
        if stripped.startswith("- "):
            body.append(bullet(stripped[2:].strip()))
            i += 1
            continue
        if re.match(r"^\d+\.\s+", stripped):
            body.append(numbered(stripped))
            i += 1
            continue

        # 空行
        if not stripped:
            i += 1
            continue

        # 普通段落（合并连续非空行为一段）
        block = []
        while i < len(lines):
            s = lines[i].strip()
            if (not s) or s.startswith("#") or s.startswith("|") or s.startswith(">") \
               or s.startswith("- ") or s.startswith("```") or re.match(r"^-{3,}$", s) \
               or re.match(r"^\d+\.\s+", s):
                break
            block.append(s)
            i += 1
        if block:
            body.append(para(inline_runs(" ".join(block))))
        else:
            # 兜底：这一行没被任何分支吃掉（例如以 | 开头但不是表格）。
            # 必须强制前进，否则 while 永远停在同一行 —— 这不是理论风险，
            # 第一次运行就是这么超时的（i 不前进 + 空段落堆内存）。
            body.append(para(inline_runs(stripped)))
            i = start_i + 1
    return "".join(body)


def cover():
    parts = [
        para(run(""), spacing='<w:spacing w:before="2200"/>'),
        para(run(TITLE, bold=True, size="56"), align="center"),
        para(run(""), spacing='<w:spacing w:before="200"/>'),
        para(run(SUBTITLE, size="26", color="44546A"), align="center"),
        para(run(""), spacing='<w:spacing w:before="600"/>'),
    ]
    for m in META:
        parts.append(para(run(m, size="22", color="595959"), align="center"))
    parts.append(para(run(""), spacing='<w:spacing w:before="1200"/>'))
    parts.append(
        para(
            run("本文档为项目总览：问题定义、四层记忆设计、九个关键决策、实测证据与已知边界。", size="21", color="7F7F7F"),
            align="center",
        )
    )
    parts.append('<w:p><w:r><w:br w:type="page"/></w:r></w:p>')
    return "".join(parts)


def toc():
    field = (
        "<w:p><w:pPr><w:pStyle w:val=\"TOCHeading\"/></w:pPr>"
        + run("目录")
        + "</w:p>"
        + "<w:p><w:r><w:fldChar w:fldCharType=\"begin\" w:dirty=\"true\"/></w:r>"
        + "<w:r><w:instrText xml:space=\"preserve\"> TOC \\o \"1-3\" \\h \\z \\u </w:instrText></w:r>"
        + "<w:r><w:fldChar w:fldCharType=\"separate\"/></w:r>"
        + run("（目录为 Word 域：全选后按 F9，或右键选择「更新域」即可生成带页码的目录）", size="20", color="808080")
        + "<w:r><w:fldChar w:fldCharType=\"end\"/></w:r></w:p>"
    )
    return field + '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'


# —————————————————— 固定部件 ——————————————————
CONTENT_TYPES = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>"""

ROOT_RELS = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>"""

DOC_RELS = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
</Relationships>"""

STYLES = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr>
  <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="微软雅黑" w:cs="Calibri"/>
  <w:sz w:val="21"/><w:szCs w:val="21"/>
</w:rPr></w:rPrDefault>
<w:pPrDefault><w:pPr><w:spacing w:line="300" w:lineRule="auto" w:before="60" w:after="120"/></w:pPr></w:pPrDefault>
</w:docDefaults>

<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>

<w:style w:type="paragraph" w:styleId="Heading1">
  <w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:qFormat/>
  <w:pPr><w:keepNext/><w:pBdr><w:bottom w:val="single" w:sz="8" w:color="2F5597"/></w:pBdr>
    <w:spacing w:before="320" w:after="140"/><w:outlineLvl w:val="0"/></w:pPr>
  <w:rPr><w:b/><w:color w:val="1F3864"/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>
</w:style>

<w:style w:type="paragraph" w:styleId="Heading2">
  <w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:qFormat/>
  <w:pPr><w:keepNext/><w:spacing w:before="240" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr>
  <w:rPr><w:b/><w:color w:val="2F5597"/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr>
</w:style>

<w:style w:type="paragraph" w:styleId="Heading3">
  <w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:qFormat/>
  <w:pPr><w:keepNext/><w:spacing w:before="200" w:after="80"/><w:outlineLvl w:val="2"/></w:pPr>
  <w:rPr><w:b/><w:color w:val="44546A"/><w:sz w:val="23"/><w:szCs w:val="23"/></w:rPr>
</w:style>

<w:style w:type="paragraph" w:styleId="Quote">
  <w:name w:val="Quote"/><w:basedOn w:val="Normal"/>
  <w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="10" w:color="9DC3E6"/></w:pBdr>
    <w:spacing w:before="140" w:after="140"/><w:ind w:left="360" w:right="240"/></w:pPr>
  <w:rPr><w:i/><w:color w:val="3B3B3B"/></w:rPr>
</w:style>

<w:style w:type="paragraph" w:styleId="Code">
  <w:name w:val="Code"/><w:basedOn w:val="Normal"/>
  <w:pPr><w:shd w:val="clear" w:fill="F7F7F7"/>
    <w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/><w:ind w:left="180"/></w:pPr>
  <w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Consolas"/><w:sz w:val="18"/></w:rPr>
</w:style>

<w:style w:type="paragraph" w:styleId="TOCHeading">
  <w:name w:val="TOC Heading"/><w:basedOn w:val="Heading1"/>
  <w:pPr><w:outlineLvl w:val="9"/></w:pPr>
</w:style>
</w:styles>"""

FOOTER = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:p><w:pPr><w:jc w:val="center"/></w:pPr>
<w:r><w:rPr><w:color w:val="808080"/><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve">DebugMem 项目书 · 第 </w:t></w:r>
<w:r><w:fldChar w:fldCharType="begin"/></w:r>
<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>
<w:r><w:fldChar w:fldCharType="separate"/></w:r>
<w:r><w:t>1</w:t></w:r>
<w:r><w:fldChar w:fldCharType="end"/></w:r>
<w:r><w:rPr><w:color w:val="808080"/><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve"> 页</w:t></w:r>
</w:p>
</w:ftr>"""

CORE = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
 xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/"
 xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<dc:title>DebugMem 项目书</dc:title>
<dc:subject>Python 调试记忆型 VS Code 扩展</dc:subject>
<dc:description>四层记忆架构（L1 轨迹 / L2 策略 / L3 环境认知 / Skill）的项目总览</dc:description>
<cp:keywords>AI Agent;长期记忆;程序性记忆;VS Code 扩展;Python</cp:keywords>
<dcterms:created xsi:type="dcterms:W3CDTF">2026-11-22T00:00:00Z</dcterms:created>
</cp:coreProperties>"""

APP = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
<Application>DebugMem docs builder</Application>
</Properties>"""


def document_xml(body):
    sect = (
        '<w:sectPr>'
        '<w:footerReference w:type="default" r:id="rId2"/>'
        '<w:pgSz w:w="11906" w:h="16838"/>'
        '<w:pgMar w:top="1276" w:right="1276" w:bottom="1276" w:left="1276" '
        'w:header="720" w:footer="720" w:gutter="0"/>'
        '<w:docGrid w:linePitch="312"/>'
        "</w:sectPr>"
    )
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        f"<w:body>{cover()}{toc()}{body}{sect}</w:body></w:document>"
    )


# —————————————— schema 顺序自检 ——————————————
# 手写 OOXML 最大的风险是**子元素顺序不符合 schema**：Word 会提示"内容有问题，是否恢复"，
# 而我在当前环境里打不开 Word 去验证（COM 自动化超时）。
# 所以把"顺序对不对"变成机械检查——这正是本项目的做法：看不见的东西就用断言钉住。
SCHEMA_ORDER = {
    "pPr": ["pStyle", "keepNext", "keepLines", "pageBreakBefore", "framePr", "widowControl", "numPr",
            "suppressLineNumbers", "pBdr", "shd", "tabs", "suppressAutoHyphens", "kinsoku", "wordWrap",
            "overflowPunct", "topLinePunct", "autoSpaceDE", "autoSpaceDN", "bidi", "adjustRightInd",
            "snapToGrid", "spacing", "ind", "contextualSpacing", "mirrorIndents", "suppressOverlap",
            "jc", "textDirection", "textAlignment", "textboxTightWrap", "outlineLvl", "divId",
            "cnfStyle", "rPr", "sectPr"],
    "rPr": ["rStyle", "rFonts", "b", "bCs", "i", "iCs", "caps", "smallCaps", "strike", "dstrike",
            "outline", "shadow", "emboss", "imprint", "noProof", "snapToGrid", "vanish", "webHidden",
            "color", "spacing", "w", "kern", "position", "sz", "szCs", "highlight", "u", "effect",
            "bdr", "shd", "fitText", "vertAlign", "rtl", "cs", "em", "lang", "eastAsianLayout"],
    "tblPr": ["tblStyle", "tblpPr", "tblOverlap", "bidiVisual", "tblStyleRowBandSize",
              "tblStyleColBandSize", "tblW", "jc", "tblCellSpacing", "tblInd", "tblBorders", "shd",
              "tblLayout", "tblCellMar", "tblLook", "tblCaption", "tblDescription"],
    "tcPr": ["cnfStyle", "tcW", "gridSpan", "hMerge", "vMerge", "tcBorders", "shd", "noWrap",
             "tcMar", "textDirection", "tcFitText", "vAlign", "hideMark"],
}


def check_order(xml, label):
    """检查每个容器的子元素顺序；返回问题列表"""
    problems = []
    for container, order in SCHEMA_ORDER.items():
        pattern = rf"<w:{container}>(.*?)</w:{container}>"
        for m in re.finditer(pattern, xml, re.S):
            inner = m.group(1)
            names = re.findall(r"<w:([A-Za-z]+)(?:[ />])", inner)
            last = -1
            for name in names:
                if name not in order:
                    continue  # 嵌套容器的子元素（如 pBdr 里的 bottom）不参与本级顺序判断
                pos = order.index(name)
                if pos < last:
                    problems.append(f"{label} <w:{container}>: <w:{name}> appears out of schema order")
                    break
                last = pos
    return problems


def main():
    if not os.path.exists(SRC):
        raise SystemExit(f"找不到源文件: {SRC}")
    md = open(SRC, encoding="utf-8").read()
    body = parse(md)
    doc = document_xml(body)

    # 生成前先做顺序自检：一旦顺序错了，宁可失败也不要产出"能生成但打不开"的文件
    issues = check_order(doc, "document.xml") + check_order(STYLES, "styles.xml") + check_order(FOOTER, "footer1.xml")
    if issues:
        print("[FAIL] OOXML element order check failed:")
        for it in issues[:20]:
            print("   " + it)
        raise SystemExit(1)
    print("[OK] OOXML element order check passed (pPr/rPr/tblPr/tcPr)")

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", CONTENT_TYPES)
        z.writestr("_rels/.rels", ROOT_RELS)
        z.writestr("docProps/core.xml", CORE)
        z.writestr("docProps/app.xml", APP)
        z.writestr("word/_rels/document.xml.rels", DOC_RELS)
        z.writestr("word/styles.xml", STYLES)
        z.writestr("word/footer1.xml", FOOTER)
        z.writestr("word/document.xml", doc)

    size = os.path.getsize(OUT)
    n_para = body.count("<w:p>")
    n_tbl = body.count("<w:tbl>")
    print(f"generated: {OUT}")
    print(f"size: {size / 1024:.1f} KB | paragraphs: {n_para} | tables: {n_tbl}")


if __name__ == "__main__":
    main()
