# Draft email to Ville de Laval's web/communications team

**To:** _(to find: Laval web team / Service des communications; if there's no direct
address, use the 3-1-1 web form and ask them to forward it)_
**Subject:** Demande d'accès pour un robot d'indexation – projet citoyen d'assistant d'information sur Laval

---

Bonjour,

Je m'appelle [NOM], résident(e) de Laval. Je développe un projet citoyen, non commercial
et **non officiel**, qui permet aux Lavallois de poser des questions sur la Ville
(avis publics, communiqués, règlements, services) à un assistant d'IA (Claude, ChatGPT, etc.),
dans la langue de leur choix. Chaque réponse **renvoie au document original sur laval.ca**.

Pour fonctionner, le service doit lire les pages publiques du site. Aujourd'hui, toute
requête automatisée (sauf robots.txt) reçoit la vérification Cloudflare « Just a moment… »
(HTTP 403). Je ne veux pas contourner cette protection, alors je vous demande la permission.

Ce que fait le robot :
- une seule requête à la fois, au moins 4 secondes d'intervalle, quelques centaines de pages par jour au maximum;
- respect de robots.txt; arrêt automatique d'une heure en cas d'erreur 429/503 ou de vérification;
- User-Agent clair : `[NOM-DU-ROBOT]/1.0 (+[URL-DU-PROJET])`, avec une page de contact;
- il conserve seulement le texte, cite de courts extraits et renvoie toujours au lien officiel;
- le service indique partout qu'il n'est pas affilié à la Ville et renvoie au 3-1-1 pour toute information officielle.

Ma demande :
1. Pourriez-vous autoriser ce User-Agent (ou une plage d'adresses IP Cloudflare Workers / un
   « verified bot ») dans vos règles Cloudflare, au moins pour `sitemap_index.xml`, les
   sous-sitemaps, les pages de nouvelles et d'avis publics, et les PDF liés?
2. Si c'est plus simple pour vous : l'API REST de WordPress (`/wp-json/wp/v2/...`) est-elle
   utilisable, ou existe-t-il un flux (RSS, données ouvertes) pour les communiqués et les avis publics?
3. Avez-vous des conditions d'utilisation ou des limites de fréquence que je devrais respecter?

Je peux vous montrer le projet avant sa mise en ligne et le modifier ou le retirer à votre demande.

Merci de votre temps,

[NOM]
[COURRIEL] · [URL-DU-PROJET]

---

## English summary (if useful)

Unofficial, non-commercial civic project. Every automated request to laval.ca except
robots.txt gets Cloudflare's managed challenge (403). We're asking for an allow rule for
a clearly identified, rate-limited crawler (1 request / ≥4 s, honours robots.txt, backs
off on 429/503/challenge, text only, always links back), or for a supported feed or REST
API for news and public notices.
