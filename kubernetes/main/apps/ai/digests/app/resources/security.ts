import config from "./security.json" with { type: "json" };
import { call, esc, room } from "./lib.ts";

type Kev = {
  vulnerabilities: { cveID: string; vendorProject: string; product: string; vulnerabilityName: string; dateAdded: string }[];
};
type Hit = { id: string; source: string; text: string; url: string };
type Memory = { seen: string[] };

const OSS = "https://seclists.org/rss/oss-sec.rss";
const KEV = "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json";
const headers = { "User-Agent": "Catbox (Security Alerts)" };

const words = (l: string[]) => new RegExp(`\\b(${l.join("|")})\\b`, "i");
const watch = words(config.watch);
const core = words(config.core);
const severe = new RegExp(config.severity, "i");
const skip = new RegExp(config.skip, "i");
const since = Date.now() - config.days * 86_400_000;
const entities: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
const decode = (s: string) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, e: string) => entities[e]);

async function oss(): Promise<Hit[]> {
  const rss = await call<string>(OSS, { headers }, "text");
  return [...rss.matchAll(/<item>([\s\S]*?)<\/item>/g)]
    .map(([, item]) => {
      const tag = (t: string) => decode(item.match(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`))?.[1].trim() ?? "");
      return { title: tag("title"), url: tag("link"), date: Date.parse(tag("pubDate")) };
    })
    .filter((i) => {
      const subject = i.title.replace(/: [^:]*$/, "");
      return i.date >= since && !skip.test(i.title) && (watch.test(subject) || (core.test(subject) && severe.test(i.title)));
    })
    .map((i) => ({ id: i.url, source: "oss-security", text: i.title, url: i.url }));
}

async function kev(): Promise<Hit[]> {
  return (await call<Kev>(KEV, { headers })).vulnerabilities
    .filter((v) => Date.parse(v.dateAdded) >= since && [watch, core].some((w) => w.test(`${v.vendorProject} ${v.product}`)))
    .map((v) => ({ id: v.cveID, source: `KEV ${v.cveID}`, text: v.vulnerabilityName, url: `https://nvd.nist.gov/vuln/detail/${v.cveID}` }));
}

const r = await room<Memory>("security");
const seen = new Set((await r.history()).flatMap((c) => c.seen ?? []));
const hits = (await Promise.all([oss(), kev()])).flat().filter((h) => !seen.has(h.id));
if (!hits.length) {
  console.log("security: nothing new");
} else {
  await r.send(
    hits.map((h) => `${h.source} — ${h.text} ${h.url}`).join("\n"),
    hits.map((h) => `<p><b>${esc(h.source)}</b> — <a href="${esc(h.url)}">${esc(h.text)}</a></p>`).join(""),
    { seen: hits.map((h) => h.id) },
  );
}
