import { CITY_NAME, CITY_PHONE, OPENDATA_HOST, OPENDATA_ORIGIN, SITE_ORIGIN, TOOL_PREFIX } from "./config";

export interface Status {
  lastRun: string | null;
  indexed: number;
  pending: number;
  blocked: string | null;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const T = {
  fr: {
    title: `${CITY_NAME} pour votre assistant IA (non officiel)`,
    lead: `Posez vos questions sur la Ville de ${CITY_NAME} à Claude, ChatGPT ou un autre assistant, dans votre langue. Les réponses citent les documents publiés sur laval.ca.`,
    url: "Adresse du connecteur",
    copy: "Copier",
    how: "Comment l'ajouter",
    covered: "Ce qui est couvert",
    coveredList: "Communiqués de presse, avis publics, règlements, documents du greffe (ordres du jour et procès-verbaux), pages de services et leurs PDF. Mis à jour une fois par jour. Pour une adresse à Laval : district électoral et conseiller, zonage, chantiers routiers et permis de construction à proximité, à partir des données ouvertes de la Ville sur Données Québec.",
    data: "Données : Ville de Laval, Données Québec, licence CC-BY 4.0",
    examples: "Exemples de questions",
    prompts: "Dans Claude et d'autres assistants, des raccourcis prêts à l'emploi apparaissent aussi dans le menu du connecteur : quoi de neuf, trouver un règlement, décisions du conseil, expliquer un document.",
    ex: ["Quels avis publics ont été publiés cette semaine?", "Que dit la nouvelle politique de déneigement?", "Quand le comité exécutif s'est-il réuni dernièrement et qu'a-t-il décidé?"],
    limits: "Limites et confidentialité",
    limitsText: `Service non officiel, non affilié à la Ville de ${CITY_NAME}. Ce n'est pas un avis juridique : pour toute information officielle, joignez la Ville au ${CITY_PHONE}. Urgences : 9-1-1. Aucun compte requis. Vos questions ne sont pas enregistrées par ce service; seuls des journaux techniques sans vos questions sont gardés pour une durée limitée chez Cloudflare. L'assistant que vous utilisez a ses propres règles de confidentialité.`,
    status: "État du service",
    other: "English",
  },
  en: {
    title: `${CITY_NAME} for your AI assistant (unofficial)`,
    lead: `Ask Claude, ChatGPT or another assistant about the City of ${CITY_NAME}, in any language. Answers cite documents published on laval.ca.`,
    url: "Connector URL",
    copy: "Copy",
    how: "How to add it",
    covered: "What's covered",
    coveredList: "Press releases, public notices, by-laws, clerk's documents (agendas and minutes), service pages and their PDFs. Refreshed once a day. For a Laval address: electoral district and councillor, zoning, nearby roadwork and building permits, from the City's open data on Données Québec.",
    data: "Data: Ville de Laval, Données Québec, CC-BY 4.0 licence",
    examples: "Example questions",
    prompts: "In Claude and other assistants, ready-made shortcuts also appear in the connector's menu: what's new, find a by-law, council decisions, explain a document.",
    ex: ["Which public notices were published this week?", "What does the new snow-removal policy say?", "When did the executive committee last meet and what did it decide?"],
    limits: "Limits and privacy",
    limitsText: `Unofficial service, not affiliated with the City of ${CITY_NAME}. Not legal advice: for anything official, contact the City at ${CITY_PHONE}. Emergencies: 9-1-1. No account needed. This service does not record your questions; only technical logs without your questions are kept for a limited time at Cloudflare. The assistant you use has its own privacy rules.`,
    status: "Service status",
    other: "Français",
  },
};

export function landingPage(lang: "fr" | "en", origin: string, s: Status): string {
  const t = T[lang];
  const mcp = `${origin}/mcp`;
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(t.title)}</title><link rel="icon" href="/icon.svg">
<style>
:root{--bg:#fff;--fg:#1d2430;--muted:#5b6575;--card:#f3f5f8;--accent:#0b5cad}
@media (prefers-color-scheme:dark){:root{--bg:#12161c;--fg:#e8ecf2;--muted:#9aa5b5;--card:#1c222b;--accent:#6aa8ff}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,sans-serif}
main{max-width:46rem;margin:0 auto;padding:2rem 16px}
h1{font-size:1.6rem;margin:.2rem 0 1rem}h2{font-size:1.1rem;margin-top:2rem}
.card{background:var(--card);border-radius:10px;padding:1rem}
code{font-family:ui-monospace,monospace;word-break:break-all}
button{font:inherit;padding:.3rem .8rem;border-radius:6px;border:1px solid var(--muted);background:none;color:var(--fg);cursor:pointer}
a{color:var(--accent)}.muted{color:var(--muted)}li{margin:.3rem 0}
</style></head><body><main>
<p class="muted"><a href="?lang=${lang === "fr" ? "en" : "fr"}">${t.other}</a></p>
<h1>${esc(t.title)}</h1><p>${esc(t.lead)}</p>
<h2>${t.url}</h2><div class="card"><code id="u">${esc(mcp)}</code> <button onclick="navigator.clipboard.writeText(document.getElementById('u').textContent)">${t.copy}</button></div>
<h2>${t.how}</h2><ul>
<li><b>Claude</b>: Customize → Connectors → + → Add custom connector → URL (OAuth: leave empty).</li>
<li><b>ChatGPT</b>: Settings → Apps &amp; Connectors → Advanced → Developer mode → Create → URL, authentication: none.</li>
<li><b>Claude Code</b>: <code>claude mcp add --transport http ${TOOL_PREFIX} ${esc(mcp)}</code></li>
<li><b>Cursor / VS Code</b>: <code>{"url": "${esc(mcp)}"}</code></li></ul>
<h2>${t.covered}</h2><p>${t.coveredList}</p>
<h2>${t.examples}</h2><ul>${t.ex.map((e) => `<li>${esc(e)}</li>`).join("")}</ul><p>${esc(t.prompts)}</p>
<h2>${t.status}</h2><div class="card"><ul>
<li>Index: ${s.indexed} documents${s.pending ? ` (+${s.pending} en attente / pending)` : ""}</li>
<li>${lang === "fr" ? "Dernière mise à jour" : "Last refresh"}: ${s.lastRun ? esc(s.lastRun.slice(0, 16).replace("T", " ")) + " UTC" : "—"}</li>
${s.blocked ? `<li>${lang === "fr" ? "Accès au site de la Ville en pause" : "City website access paused"}: ${esc(s.blocked)}</li>` : ""}
</ul></div>
<h2>${t.limits}</h2><p class="muted">${esc(t.limitsText)}</p>
<p class="muted">Source: <a href="${SITE_ORIGIN}">${SITE_ORIGIN}</a></p>
<p class="muted">${esc(t.data)} · <a href="${OPENDATA_ORIGIN}/recherche/organization/ville-de-laval">${OPENDATA_HOST}</a></p>
</main></body></html>`;
}

export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0b5cad"/><path d="M16 46V18h6v22h14v6z" fill="#fff"/><circle cx="44" cy="24" r="6" fill="#7fd1ff"/></svg>`;
