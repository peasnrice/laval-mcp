import { DEFAULTS } from "./config";
import { normalizeText } from "./text";

const EMBED_MODEL = "@cf/baai/bge-m3";
export const EMBED_DIMS = 1024;

export function isPdf(contentType: string, body: ArrayBuffer): boolean {
  if (/application\/pdf/i.test(contentType)) return true;
  const head = new Uint8Array(body.slice(0, 5));
  return String.fromCharCode(...head) === "%PDF-";
}

/** PDF → text: Workers AI toMarkdown first, unpdf as fallback. */
export async function pdfToText(ai: Ai, body: ArrayBuffer, name = "document.pdf"): Promise<string> {
  return (await pdfExtract(ai, body, name)).text;
}

/**
 * PDF → text, plus each page's start offset in that text when the extractor gives
 * per-page text: unpdf does; toMarkdown returns one undivided document (pages: null).
 */
export async function pdfExtract(ai: Ai, body: ArrayBuffer, name = "document.pdf"): Promise<{ text: string; pages: number[] | null }> {
  try {
    const res: any = await (ai as any).toMarkdown({ name, blob: new Blob([body], { type: "application/pdf" }) });
    const one = Array.isArray(res) ? res[0] : res;
    if (one && one.format !== "error" && typeof one.data === "string") {
      const text = normalizeText(stripMarkdownNoise(one.data));
      if (text.length > 30) return { text, pages: null };
    }
  } catch (e) {
    console.error("toMarkdown failed, falling back to unpdf", e);
  }
  if (body.byteLength > DEFAULTS.unpdfMaxBytes) {
    // Would exceed the Worker's 128 MB and kill the whole run (see DEFAULTS.unpdfMaxBytes).
    throw new Error(`toMarkdown failed and the PDF (${Math.round(body.byteLength / 1048576)} MB) is too large for in-Worker extraction`);
  }
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(body.slice(0)));
  const { text } = await extractText(pdf, { mergePages: false });
  const raw = Array.isArray(text) ? text : [text];
  // Same text as before (content hashes stay stable); page starts found in it afterwards.
  const out = normalizeText(raw.join("\n\n"));
  const pages: number[] = [];
  let at = 0;
  for (const p of raw) {
    const head = normalizeText(p).slice(0, 40);
    // From just past the previous page's start, so a running header repeated on every page still advances.
    const i = head ? out.indexOf(head, pages.length ? at + 1 : 0) : -1;
    if (i >= 0) at = i;
    pages.push(at);
  }
  return { text: out, pages };
}

function stripMarkdownNoise(md: string): string {
  return md
    .replace(/^#\s*Metadata[\s\S]*?(?=^#|$)/m, "") // toMarkdown's metadata block
    .replace(/!\[[^\]]*]\([^)]*\)/g, "")
    .replace(/^#{1,6}\s+/gm, "## ");
}

export async function embed(ai: Ai, texts: string[]): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += 16) {
    const res: any = await ai.run(EMBED_MODEL as any, { text: texts.slice(i, i + 16) } as any);
    // Cloudflare's bge-m3 page doesn't document the output field; we expect { data: number[][] }
    // with 1024-d vectors (as in the Vaudreuil-Dorion deployment). Fail loudly otherwise.
    const data = res?.data as number[][] | undefined;
    if (!Array.isArray(data) || data.length !== Math.min(16, texts.length - i)) {
      throw new Error(`embedding: unexpected response shape (keys: ${Object.keys(res ?? {}).join(",")})`);
    }
    const bad = data.find((v) => !Array.isArray(v) || v.length !== EMBED_DIMS);
    if (bad) throw new Error(`embedding: expected ${EMBED_DIMS} dimensions, got ${Array.isArray(bad) ? bad.length : typeof bad}`);
    out.push(...data);
  }
  return out;
}

/** For /admin/check-embeddings: report what the model actually returns. */
export async function describeEmbedding(ai: Ai) {
  const res: any = await ai.run(EMBED_MODEL as any, { text: ["Collecte des feuilles mortes à Laval"] } as any);
  return {
    model: EMBED_MODEL,
    keys: Object.keys(res ?? {}),
    shape: res?.shape ?? null,
    vectors: Array.isArray(res?.data) ? res.data.length : null,
    dimensions: Array.isArray(res?.data?.[0]) ? res.data[0].length : null,
    expected_dimensions: EMBED_DIMS,
  };
}
