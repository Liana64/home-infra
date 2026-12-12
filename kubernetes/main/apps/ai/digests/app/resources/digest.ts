import config from "./digests.json" with { type: "json" };
import weather from "./weather.json" with { type: "json" };
import {
  clean,
  cleanText,
  detectInputThreats,
  type Finding,
  formatAlert,
  guardSystem,
  guardUser,
  type Item,
  makeNonce,
  safeUrl,
  selectEntries,
  snippet,
  validateItems,
  wrapData,
} from "./guard.ts";
import { call, dry, env, esc, forecast, notify, room } from "./lib.ts";

type Section = { max: number; paths?: string[]; weekdays?: number[]; prompt?: string; forecast?: string; snippetWords?: number };
type Digest = {
  title: string;
  feedPatterns: string[];
  skipPattern?: string;
  priorityPattern?: string;
  focus: string;
  sections: Record<string, Section>;
};
type Feed = { id: number; title: string; category: { title: string } };
type Entry = { id: number; title: string; url: string; content: string; published_at: string; feed: { title: string } };
type RankedEntry = Entry & { href: string; cleanTitle: string; priority: boolean; section: string };
type Memory = { digest: string; cursor: Record<string, number>; reported?: string[] };

const MINIFLUX = "http://miniflux.home.svc.cluster.local/v1";
const CATBOX = "http://catbox-proxy.ai.svc.cluster.local:8080/v1/chat/completions";
const MAX_SECTION_ENTRIES = 120;

const day = (offset: number, weekday?: "short") =>
  new Date(Date.now() + offset * 86_400_000).toLocaleDateString("en-US", { weekday, month: "short", day: "numeric" });
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

async function run(name: string, d: Digest): Promise<void> {
  const r = await room<Memory>(name);
  const prev = (await r.history()).filter((c) => c.digest === name).slice(0, 5);
  const cursor = prev[0]?.cursor ?? {};

  const miniflux = <T>(path: string) => call<T>(MINIFLUX + path, { headers: { "X-Auth-Token": env("MINIFLUX_TOKEN") } });
  const patterns = d.feedPatterns.map((p) => new RegExp(p, "i"));
  const feeds = (await miniflux<Feed[]>("/feeds"))
    .filter((f) => patterns.some((p) => p.test(`${f.category.title}/${f.title}`)));
  if (!feeds.length) throw new Error(`${name}: no feeds match ${d.feedPatterns}`);

  const after = Math.floor(Date.now() / 1000) - config.days * 86_400;
  const pages = await Promise.all(
    feeds.map((f) =>
      miniflux<{ entries: Entry[] }>(`/feeds/${f.id}/entries?published_after=${after}&limit=1000&order=published_at&direction=desc`)
    ),
  );
  const all = pages.flatMap((p) => p.entries);

  const dow = new Date().getDay();
  const active = Object.entries(d.sections).filter(([, s]) => !s.weekdays || s.weekdays.includes(dow));
  const names = active.map(([k]) => k);
  const skip = new RegExp(d.skipPattern ?? "(?!)", "i");
  const priority = new RegExp(d.priorityPattern ?? "(?!)", "i");
  const entries = all.flatMap((e): RankedEntry[] => {
    const parsed = safeUrl(e.url);
    if (!parsed) return [];
    const cleanTitle = cleanText(e.title, 180);
    if (!cleanTitle || skip.test(cleanTitle)) return [];
    const p = priority.test(`${cleanTitle} ${parsed.href}`);
    const path = parsed.pathname.split("/")[1];
    const section = (active.find(([, s]) => s.paths?.includes(path)) ?? active.find(([, s]) => !s.paths))?.[0] ?? "";
    if (!section || e.id <= (cursor[section] ?? 0)) return [];
    return [{ ...e, href: parsed.href, cleanTitle, priority: p, section }];
  });
  if (!entries.length) return console.log(`${name}: nothing new`);

  const vars: Record<string, string | number> = {
    TITLE: d.title,
    FOCUS: d.focus,
    MAX_WORDS: config.maxWords,
    TODAY: day(0, "short"),
    END: day(6, "short"),
  };
  const fill = (t: string) =>
    t.replace(/\{\{(\w+)\}\}/g, (_, k: string) => {
      if (!(k in vars)) throw new Error(`${name}: unknown template var ${k}`);
      return String(vars[k]);
    });
  const place = active.find(([, s]) => s.forecast)?.[1].forecast;
  if (place) {
    const point = (weather.places as { name: string; point: string }[]).find((p) => p.name === place)?.point;
    if (!point) throw new Error(`${name}: unknown forecast place ${place}`);
    vars.FORECAST = clean(
      (await forecast(point)).slice(0, 6).map((p) =>
        `${p.name}: ${p.shortForecast}, ${p.temperature}°${p.temperatureUnit}, ${p.probabilityOfPrecipitation.value ?? 0}% precip`
      ).join("; "),
      800,
    );
  }
  const prevReported = [
    ...new Set(
      prev.flatMap((c) => Array.isArray(c.reported) ? c.reported : []).filter((t): t is string => typeof t === "string"),
    ),
  ].slice(0, 40);

  const digest: [string, RankedEntry[], Item[]][] = [];
  const findings: Finding[] = [];
  const checkControlTokens = name !== "ai" && name !== "tech";
  for (const [k, s] of active) {
    const secEntries = selectEntries(entries.filter((e) => e.section === k), MAX_SECTION_ENTRIES);
    if (!secEntries.length) continue;

    for (const e of secEntries) {
      for (const signal of detectInputThreats(`${e.title} ${e.feed.title} ${e.content}`, checkControlTokens)) {
        findings.push({ section: k, signal, detail: `feed="${cleanText(e.feed.title, 40)}" entry=${e.id}`, high: true });
      }
    }

    const nonce = makeNonce();
    const dataTag = `untrusted_feed_${nonce}`;
    const prevTag = `untrusted_reported_${nonce}`;
    const reported = prevReported.map((t) => cleanText(t, 180, nonce)).filter(Boolean);
    vars.REPORTED = reported.length ? wrapData(prevTag, reported) : "nothing";
    const payload = secEntries.map((e, i) => ({
      id: i + 1,
      ...(e.priority ? { priority: true } : {}),
      feed: cleanText(e.feed.title, 60, nonce),
      date: clean(e.published_at.slice(0, 10), 10, nonce),
      title: clean(e.cleanTitle, 180, nonce),
      snippet: snippet(e.content, s.snippetWords ?? config.snippetWords, nonce),
    }));
    vars.SECTIONS = [
      `## ${k}: up to ${s.max} items, more only if critical`,
      ...(s.prompt ? [fill(s.prompt)] : []),
      wrapData(dataTag, payload),
    ].join("\n");

    const item = {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: { type: "integer", minimum: 1, maximum: secEntries.length },
          minItems: 1,
          maxItems: 3,
        },
        importance: { enum: ["critical", "major"] },
        update: { type: "boolean" },
        label: { type: "string", minLength: 1 },
        text: { type: "string", minLength: 1 },
      },
      required: ["ids", "importance", "update", "label", "text"],
      additionalProperties: false,
    };
    const res = await call<{ choices: { message: { content: string } }[] }>(CATBOX, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: config.model,
        temperature: 0.3,
        max_tokens: Math.min(2048, Math.max(512, (s.max + 2) * 256)),
        chat_template_kwargs: { enable_thinking: false },
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "digest",
            schema: {
              type: "object",
              properties: { [k]: { type: "array", items: item, maxItems: s.max + 2 } },
              required: [k],
              additionalProperties: false,
            },
          },
        },
        messages: [
          { role: "system", content: guardSystem(fill(config.systemPrompt), dataTag, prevTag) },
          { role: "user", content: guardUser(fill(config.userPrompt), dataTag, prevTag) },
        ],
      }),
    });
    const parsed = JSON.parse(res.choices?.[0]?.message?.content ?? "{}");
    const raw = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    if (dry) console.log(JSON.stringify(raw));
    const priorityIds = new Set(secEntries.flatMap((e, i) => e.priority ? [i + 1] : []));
    const { items, dropped, signals } = validateItems(raw[k], {
      entryCount: secEntries.length,
      max: s.max,
      maxWords: config.maxWords,
      nonce,
      hasReported: reported.length > 0,
      priorityIds,
    });
    if (dropped.length) console.warn(`${name}/${k}: dropped ${dropped.length} item(s): ${dropped.join("; ")}`);
    const counts = new Map<"nonce_leak" | "url_in_output", number>();
    for (const sig of signals) counts.set(sig, (counts.get(sig) ?? 0) + 1);
    for (const [signal, count] of counts) {
      findings.push({ section: k, signal, detail: `${count} item(s) dropped`, high: signal === "nonce_leak" });
    }
    if (items.length) digest.push([k, secEntries, items]);
  }
  const alert = formatAlert(findings);
  if (alert) await notify(`Digest guard: ${name}`, alert.body, alert.priority);
  if (!digest.length) return console.log(`${name}: nothing new`);

  const heads = digest.length > 1;
  let n = 0;
  const cite = (secEntries: RankedEntry[], ids: number[]) =>
    ids.map((id) => `<a href="${esc(secEntries[id - 1].href)}">${++n}</a>`).join(",");
  const mark = (i: Item) => (i.importance === "critical" ? "Alert: " : "") + (i.update ? "↳ " : "") + i.label;
  const body = [
    d.title,
    ...digest.flatMap(([k, , l]) => ["", ...(heads ? [cap(k)] : []), ...l.map((i) => `• ${mark(i)} — ${i.text}`)]),
  ].join("\n");
  const html = `<p><b>${esc(d.title)}</b></p>` + digest.map(([k, secEntries, l]) =>
    (heads ? `<p><b>${cap(k)}</b></p>` : "") +
    `<ul>${l.map((i) => `<li><b>${esc(mark(i))}</b> — ${esc(i.text)}<sup>${cite(secEntries, i.ids)}</sup></li>`).join("")}</ul>`
  ).join("");
  const cited = [
    ...new Set(
      digest.flatMap(([, secEntries, l]) =>
        l.flatMap((i) =>
          i.ids.map((id) =>
            `${clean(secEntries[id - 1].published_at.slice(0, 10), 10)}: ${clean(secEntries[id - 1].cleanTitle, 140)}`
          )
        )
      ),
    ),
  ];
  const top = Math.max(...all.map((e) => e.id));
  await r.send(body, html, {
    digest: name,
    cursor: { ...cursor, ...Object.fromEntries(names.map((k) => [k, top])) },
    reported: cited,
  });
}

let failed = false;
for (const name of Deno.args) {
  try {
    const d = (config.digests as Record<string, Digest>)[name];
    if (!d) throw new Error(`unknown digest ${name}`);
    await run(name, d);
  } catch (e) {
    console.error(e);
    failed = true;
  }
}
if (failed) Deno.exit(1);
