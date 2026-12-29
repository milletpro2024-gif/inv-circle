/**
 * Dependency-free exporters: CSV (RFC 4180, formula-injection safe), XLSX
 * (Office Open XML in a deflated ZIP) and a compact tabular PDF writer.
 */
import zlib from "node:zlib";

export interface Column {
  key: string;
  label: string;
  /** numeric columns are right-aligned and written as numbers in XLSX */
  numeric?: boolean;
  width?: number;
}
export type Row = Record<string, string | number | null | undefined>;

function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  // Prevent CSV formula injection in spreadsheet apps.
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(columns: Column[], rows: Row[], preamble: string[] = []): string {
  const lines = [...preamble.map((p) => csvCell(p)), columns.map((c) => csvCell(c.label)).join(",")];
  for (const r of rows) lines.push(columns.map((c) => csvCell(r[c.key])).join(","));
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

// ─── ZIP / XLSX ───
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function zip(files: { name: string; data: Buffer | string }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, "utf8");
    const comp = zlib.deflateRawSync(raw);
    const name = Buffer.from(f.name, "utf8");
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(0, 10);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(0, 12);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const xmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");

function colName(i: number): string {
  let s = "";
  i++;
  while (i > 0) {
    const m = (i - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    i = Math.floor((i - 1) / 26);
  }
  return s;
}

export function toXlsx(sheetName: string, columns: Column[], rows: Row[], preamble: string[] = []): Buffer {
  const out: string[] = [];
  let r = 1;
  const cell = (c: number, v: unknown, numeric = false, style = 0) => {
    const ref = `${colName(c)}${r}`;
    if (v === null || v === undefined || v === "") return `<c r="${ref}" s="${style}"/>`;
    if (numeric && /^-?\d+(\.\d+)?$/.test(String(v))) return `<c r="${ref}" s="${style || 2}"><v>${v}</v></c>`;
    return `<c r="${ref}" t="inlineStr" s="${style}"><is><t xml:space="preserve">${xmlEsc(String(v))}</t></is></c>`;
  };
  for (const p of preamble) {
    out.push(`<row r="${r}">${cell(0, p)}</row>`);
    r++;
  }
  out.push(`<row r="${r}">${columns.map((c, i) => cell(i, c.label, false, 1)).join("")}</row>`);
  r++;
  for (const row of rows) {
    out.push(`<row r="${r}">${columns.map((c, i) => cell(i, row[c.key], c.numeric)).join("")}</row>`);
    r++;
  }
  const cols = columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width ?? Math.max(12, Math.min(40, c.label.length + 4))}" customWidth="1"/>`).join("");
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="${preamble.length + 1}" topLeftCell="A${preamble.length + 2}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${out.join("")}</sheetData></worksheet>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="3"><xf/><xf fontId="1" applyFont="1"/><xf numFmtId="164" applyNumberFormat="1"/></cellXfs></styleSheet>`;
  const name = xmlEsc(sheetName.slice(0, 31).replace(/[\\/?*[\]:]/g, " "));
  return zip([
    { name: "[Content_Types].xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>` },
    { name: "_rels/.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: "xl/workbook.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${name}" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: "xl/worksheets/sheet1.xml", data: sheet },
    { name: "xl/styles.xml", data: styles },
  ]);
}

// ─── PDF ───
function pdfText(s: string): string {
  const ascii = s
    .replace(/₹/g, "INR ")
    .replace(/[–—]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/•/g, "*")
    .replace(/[^\x20-\x7e]/g, "?");
  return ascii.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

const textWidth = (s: string, size: number) => s.length * size * 0.52;

export interface PdfDoc {
  title: string;
  subtitle?: string;
  meta?: string[];
  columns: (Column & { width: number })[];
  rows: Row[];
  summary?: [string, string][];
  footer?: string;
}

/** A4 landscape tabular report with header, metadata, repeated column headings and page numbers. */
export function toPdf(doc: PdfDoc): Buffer {
  const W = 842;
  const H = 595;
  const M = 36;
  const pages: string[] = [];
  let ops: string[] = [];
  let y = 0;
  const text = (x: number, yy: number, s: string, size = 8, bold = false, color = "0.1 0.12 0.2") => {
    ops.push(`BT ${color} rg /${bold ? "F2" : "F1"} ${size} Tf ${x.toFixed(1)} ${yy.toFixed(1)} Td (${pdfText(s)}) Tj ET`);
  };
  const totalW = doc.columns.reduce((a, c) => a + c.width, 0);
  const scale = (W - 2 * M) / totalW;
  const cols = doc.columns.map((c) => ({ ...c, w: c.width * scale }));
  const header = (first: boolean) => {
    ops.push(`0.078 0.082 0.184 rg 0 ${H - 56} ${W} 56 re f`);
    ops.push(`0 0.733 0.847 rg ${M} ${H - 18} 28 3 re f`);
    text(M, H - 34, "INVESTORS CIRCLE", 9, true, "1 1 1");
    text(M + 110, H - 34, pdfText(doc.title).length > 90 ? doc.title.slice(0, 90) : doc.title, 12, true, "1 1 1");
    if (doc.subtitle) text(M + 110, H - 48, doc.subtitle, 8, false, "0.75 0.8 0.9");
    y = H - 74;
    if (first && doc.meta?.length) {
      for (const m of doc.meta) {
        text(M, y, m, 8, false, "0.3 0.33 0.42");
        y -= 11;
      }
      y -= 4;
    }
    let x = M;
    ops.push(`0.145 0.169 0.29 rg ${M} ${y - 4} ${W - 2 * M} 15 re f`);
    for (const c of cols) {
      const label = c.label;
      text(c.numeric ? x + c.w - 4 - textWidth(label, 7.5) : x + 4, y, label, 7.5, true, "1 1 1");
      x += c.w;
    }
    y -= 16;
  };
  const newPage = (first = false) => {
    if (ops.length) pages.push(ops.join("\n"));
    ops = [];
    header(first);
  };
  newPage(true);
  doc.rows.forEach((r, idx) => {
    if (y < M + 30) newPage();
    if (idx % 2 === 1) ops.push(`0.95 0.96 0.98 rg ${M} ${y - 4} ${W - 2 * M} 13 re f`);
    let x = M;
    for (const c of cols) {
      let s = r[c.key] === null || r[c.key] === undefined ? "" : String(r[c.key]);
      const maxChars = Math.floor((c.w - 8) / (7.5 * 0.52));
      if (s.length > maxChars) s = s.slice(0, Math.max(0, maxChars - 1)) + "~";
      text(c.numeric ? x + c.w - 4 - textWidth(s, 7.5) : x + 4, y, s, 7.5);
      x += c.w;
    }
    y -= 13;
  });
  if (doc.summary?.length) {
    if (y < M + 30 + doc.summary.length * 12) newPage();
    y -= 8;
    for (const [k, v] of doc.summary) {
      text(W - M - 300, y, k, 8.5, true);
      text(W - M - 4 - textWidth(v, 8.5), y, v, 8.5, true);
      y -= 12;
    }
  }
  pages.push(ops.join("\n"));

  const objs: string[] = [];
  const add = (s: string) => {
    objs.push(s);
    return objs.length;
  };
  const catalog = add("");
  const pagesObj = add("");
  const f1 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const f2 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  const kids: number[] = [];
  pages.forEach((content, i) => {
    const foot = `BT 0.45 0.48 0.56 rg /F1 7 Tf ${M} 18 Td (${pdfText(`${doc.footer ?? "Generated by Investors Circle"}  |  Page ${i + 1} of ${pages.length}`)}) Tj ET`;
    const stream = `${content}\n${foot}`;
    const sid = add(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${sid} 0 R >>`));
  });
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  let body = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}
