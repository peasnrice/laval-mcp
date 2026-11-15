import { parse } from "node-html-parser";
import { SITE_ORIGIN } from "./config";
import { decodeEntities, stripTags } from "./text";

// ---------- WordPress REST ----------

export interface WpItem {
  id: number;
  link: string;
  title: string;
  date: string; // site-local ISO, no zone
  modified: string; // site-local ISO, no zone
  contentHtml: string;
}

export function parseWpList(json: string): WpItem[] {
  const data = JSON.parse(json);
  if (!Array.isArray(data)) throw new Error("WordPress REST: expected an array");
  return data.map((it: any) => ({
    id: Number(it.id),
    link: String(it.link),
    title: stripTags(String(it.title?.rendered ?? "")),
    date: String(it.date ?? ""),
    modified: String(it.modified ?? it.date ?? ""),
    contentHtml: String(it.content?.rendered ?? ""),
  }));
}

export const wpListUrl = (type: string, params: Record<string, string | number>) => {
  const u = new URL(`${SITE_ORIGIN}/wp-json/wp/v2/${type}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  return u.href;
};

// ---------- Public notices listing ----------

export interface NoticeItem {
  url: string; // PDF
  title: string;
  date: string; // YYYY-MM-DD
  summary: string;
}

export function parseNoticesPage(html: string): { items: NoticeItem[]; lastPage: number } {
  const root = parse(html);
  const items: NoticeItem[] = [];
  for (const el of root.querySelectorAll(".public-notice-item")) {
    const a = el.querySelector("a.public-notice-item__inner") ?? el.querySelector("a[href]");
    const href = a?.getAttribute("href");
    if (!href) continue;
    const dt = el.querySelector("time")?.getAttribute("datetime") ?? "";
    const date = /^\d{4}-\d{2}-\d{2}/.exec(dt)?.[0];
    if (!date) continue;
    const title = stripTags(el.querySelector(".public-notice-item__title--span")?.innerHTML ?? "");
    const ex = el.querySelector(".public-notice-item__excerpt");
    const summary = ex
      ? ex
          .querySelectorAll("li, p")
          .map((n) => stripTags(n.innerHTML))
          .filter(Boolean)
          .join(" · ")
      : "";
    items.push({ url: new URL(decodeEntities(href), SITE_ORIGIN).href, title: title || "Avis public", date, summary });
  }
  let lastPage = 1;
  for (const m of html.matchAll(/data-page="(\d+)"/g)) lastPage = Math.max(lastPage, Number(m[1]));
  return { items, lastPage };
}

// ---------- Registry ("Documents du greffe") titles ----------

/**
 * Some registry documents (meeting minutes and agendas) have coded titles such as
 * "CE_PV_HC_09h07_2026_11_11". We don't translate the codes (their meanings aren't
 * published); we only read the meeting date, and take the readable title from the
 * document's own first line at index time (see titleFromMinutes).
 */
export function registryCode(raw: string): { isCode: boolean; date?: string } {
  const m = /^[A-Z]{2,4}(?:_[A-Z]{2,4}){1,3}_(?:\d{1,2}h\d{2}_)?(\d{4})_(\d{2})_(\d{2})$/.exec(raw.trim());
  return m ? { isCode: true, date: `${m[1]}-${m[2]}-${m[3]}` } : { isCode: false };
}

/**
 * Minutes: "PROCÈS-VERBAL D'UNE SÉANCE À HUIS CLOS DU COMITÉ EXÉCUTIF DE LA VILLE DE LAVAL tenue le mercredi 11 novembre 2026 à 9 h 07 …"
 * Agendas: "Ordre du jour de la séance publique du Comité exécutif du mercredi 18 novembre 2026 à 9 h 00" (/documents/142801/).
 */
export function titleFromMinutes(text: string): string | null {
  const flat = text.replace(/\s+/g, " ");
  const m = /((?:PROCÈS-VERBAL|ORDRE DU JOUR)[^.;:]{10,200}?\b(?:tenue? le|du)\s+\p{L}+\s+\d{1,2}(?:er)?\s+\p{L}+\s+\d{4}(?:\s+à\s+\d{1,2}\s*h\s*\d{0,2})?)/iu.exec(flat);
  if (!m) return null;
  const t = m[1].trim();
  // Sentence case for the all-caps part, keep the rest as written.
  return t.replace(/^[^a-zà-ÿ]+(?=\s[a-zà-ÿ])/u, (caps) => caps.charAt(0) + caps.slice(1).toLowerCase().replace(/\bville de laval\b/, "Ville de Laval"));
}

// ---------- robots.txt ----------

export function robotsDisallows(robots: string, agent = "*"): string[] {
  const out: string[] = [];
  let applies = false;
  for (const line of robots.split(/\r?\n/)) {
    const [k, ...rest] = line.split(":");
    const key = k.trim().toLowerCase();
    const val = rest.join(":").trim();
    if (key === "user-agent") applies = val === "*" || val.toLowerCase() === agent.toLowerCase();
    else if (applies && key === "disallow" && val) out.push(val);
  }
  return out;
}

/** The registry code behind a title: the bare code, or the "[CODE]" suffix of a derived title. */
export function registryCodeOf(title: string): string | null {
  if (registryCode(title).isCode) return title.trim();
  const m = /\[([^\]]+)\]$/.exec(title.trim());
  return m && registryCode(m[1]).isCode ? m[1] : null;
}
