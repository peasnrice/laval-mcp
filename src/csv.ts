// RFC 4180 CSV, parsed incrementally so a 40 MB file never sits in memory at once.
// Handles a UTF-8 BOM, CRLF / LF / CR line ends, quoted fields with commas, quotes ("")
// and line breaks, and chunks that split anywhere (even inside "" or CRLF).

export class CsvError extends Error {
  override name = "CsvError";
}

const enum S {
  /** Before the first character of a field. */
  FieldStart,
  Unquoted,
  Quoted,
  /** Saw a quote inside a quoted field: "" (a literal quote) or the closing quote. */
  QuoteInQuoted,
}

const COMMA = 44;
const QUOTE = 34;
const LF = 10;
const CR = 13;

export class CsvParser {
  private state = S.FieldStart;
  private field = "";
  private row: string[] = [];
  private first = true;
  /** The previous chunk ended with CR: skip a leading LF. */
  private skipLf = false;
  /** The current row has a quoted field (so a lone `""` is a record, not a blank line). */
  private rowQuoted = false;

  /** Feeds a chunk of text; returns the rows it completed. */
  push(chunk: string): string[][] {
    const out: string[][] = [];
    let s = chunk;
    if (this.first && s.length) {
      if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
      this.first = false;
    }
    const n = s.length;
    let i = 0;
    if (this.skipLf && n) {
      if (s.charCodeAt(0) === LF) i = 1;
      this.skipLf = false;
    }
    while (i < n) {
      const c = s.charCodeAt(i);
      switch (this.state) {
        case S.FieldStart:
          if (c === QUOTE) {
            this.state = S.Quoted;
            this.rowQuoted = true;
            i++;
          } else if (c === COMMA) {
            this.row.push("");
            i++;
          } else if (c === LF || c === CR) {
            // Fields are only pushed at a comma, so a non-empty row means "…,<EOL>".
            if (this.row.length) this.row.push("");
            this.finishRow(out);
            i = this.afterEol(s, i, c);
          } else {
            this.state = S.Unquoted;
          }
          break;
        case S.Unquoted: {
          let j = i;
          while (j < n) {
            const d = s.charCodeAt(j);
            if (d === COMMA || d === LF || d === CR) break;
            j++;
          }
          this.field += s.slice(i, j);
          i = j;
          if (i < n) i = this.endField(s, i, out);
          break;
        }
        case S.Quoted: {
          const j = s.indexOf('"', i);
          if (j === -1) {
            this.field += s.slice(i);
            i = n;
          } else {
            this.field += s.slice(i, j);
            this.state = S.QuoteInQuoted;
            i = j + 1;
          }
          break;
        }
        case S.QuoteInQuoted:
          if (c === QUOTE) {
            this.field += '"';
            this.state = S.Quoted;
            i++;
          } else if (c === COMMA || c === LF || c === CR) {
            i = this.endField(s, i, out);
          } else {
            // Lenient: text after a closing quote is kept ("ab"c → abc).
            this.state = S.Unquoted;
          }
          break;
      }
    }
    return out;
  }

  /** Flushes the last row; throws on an unterminated quoted field. */
  end(): string[][] {
    const out: string[][] = [];
    if (this.state === S.Quoted) throw new CsvError("unterminated quoted field");
    if (this.state === S.Unquoted || this.state === S.QuoteInQuoted) this.row.push(this.field);
    else if (this.row.length) this.row.push(""); // trailing comma at end of file
    this.field = "";
    this.state = S.FieldStart;
    this.finishRow(out);
    return out;
  }

  /** At a comma or line end that closes the current field. */
  private endField(s: string, i: number, out: string[][]): number {
    const c = s.charCodeAt(i);
    this.row.push(this.field);
    this.field = "";
    this.state = S.FieldStart;
    if (c === COMMA) return i + 1;
    this.finishRow(out);
    return this.afterEol(s, i, c);
  }

  private finishRow(out: string[][]) {
    // A blank line is not a record.
    if (this.row.length > 1 || (this.row.length === 1 && (this.row[0] !== "" || this.rowQuoted))) out.push(this.row);
    this.row = [];
    this.rowQuoted = false;
  }

  private afterEol(s: string, i: number, c: number): number {
    if (c === CR) {
      if (i + 1 < s.length) return s.charCodeAt(i + 1) === LF ? i + 2 : i + 1;
      this.skipLf = true;
    }
    return i + 1;
  }
}

/** Whole-string convenience (tests, small files). */
export function parseCsv(text: string): string[][] {
  const p = new CsvParser();
  return [...p.push(text), ...p.end()];
}

export class TooLargeError extends Error {
  override name = "TooLargeError";
}

/** Rows (arrays) → records keyed by the first row, the header (trimmed, BOM removed). */
export class CsvRecords {
  header: string[] | null = null;
  take(rows: string[][]): Record<string, string>[] {
    const out: Record<string, string>[] = [];
    for (const r of rows) {
      if (!this.header) {
        this.header = r.map((h) => h.replace(/^﻿/, "").trim());
        continue;
      }
      const rec: Record<string, string> = {};
      for (let k = 0; k < this.header.length; k++) rec[this.header[k]] = r[k] ?? "";
      out.push(rec);
    }
    return out;
  }
}

/**
 * Decodes a UTF-8 byte stream and yields one record per data row, keyed by the header.
 * Stops with TooLargeError past `maxBytes`, and cancels the download if the consumer
 * stops early.
 */
export async function* csvRecords(body: ReadableStream<Uint8Array>, maxBytes = Infinity): AsyncGenerator<Record<string, string>> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const parser = new CsvParser();
  const recs = new CsvRecords();
  let bytes = 0;
  let finished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new TooLargeError(`more than ${maxBytes} bytes`);
      yield* recs.take(parser.push(decoder.decode(value, { stream: true })));
    }
    finished = true;
    yield* recs.take(parser.push(decoder.decode()));
    yield* recs.take(parser.end());
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    else reader.releaseLock();
  }
}
