import config from "./digests.json" with { type: "json" };
import weather from "./weather.json" with { type: "json" };
import { call, dry, env, esc, forecast, room } from "./lib.ts";

type Section = { max: number; paths?: string[]; weekdays?: number[]; prompt?: string; forecast?: string };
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
type Item = { ids: number[]; importance: "critical" | "major"; update: boolean; label: string; text: string };
type Memory = { digest: string; cursor: Record<string, number> };

const MINIFLUX = "http://miniflux.home.svc.cluster.local/v1";
const CATBOX = "http://catbox-proxy.ai.svc.cluster.local:8080/v1/chat/completions";

const day = (offset: number, weekday?: "short") =>
  new Date(Date.now() + offset * 86_400_000).toLocaleDateString("en-US", { weekday, month: "short", day: "numeric" });
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

async function run(name: string, d: Digest): Promise<void> {
  const r = await room<Memory>(name);
  const prev = (await r.history()).filter((c) => c.digest === name).slice(0, 2);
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
  const rank = (e: { section: string; priority: boolean }) => 2 * names.indexOf(e.section) - Number(e.priority);
  const entries = all
    .map((e) => {
      const p = priority.test(`${e.title} ${e.url}`);
      const path = new URL(e.url).pathname.split("/")[1];
      const section = active.find(([, s]) => !s.paths || s.paths.includes(path))?.[0] ?? (p ? names[0] : "");
      return { ...e, priority: p, section };
    })
    .filter((e) => e.section && e.id > (cursor[e.section] ?? 0) && !skip.test(e.title))
    .sort((a, b) => rank(a) - rank(b));
  if (!entries.length) return console.log(`${name}: nothing new`);

  const vars: Record<string, string | number> = {
    TITLE: d.title,
    FOCUS: d.focus,
    MAX_WORDS: config.maxWords,
    TODAY: day(0, "short"),
    FRI: day((12 - dow) % 7),
    SAT: day(6 - dow),
    SUN: day((7 - dow) % 7),
  };
  const fill = (t: string) =>
    t.replace(/\{\{(\w+)\}\}/g, (_, k: string) => {
      if (!(k in vars)) throw new Error(`${name}: unknown template var ${k}`);
      return String(vars[k]);
    });
  const snippet = (html: string) =>
    html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().split(" ").slice(0, config.snippetWords).join(" ");
  const place = active.find(([, s]) => s.forecast)?.[1].forecast;
  if (place) {
    const point = (weather.places as { name: string; point: string }[]).find((p) => p.name === place)?.point;
    if (!point) throw new Error(`${name}: unknown forecast place ${place}`);
    vars.FORECAST = (await forecast(point)).slice(0, 6).map((p) =>
      `${p.name}: ${p.shortForecast}, ${p.temperature}°${p.temperatureUnit}, ${p.probabilityOfPrecipitation.value ?? 0}% precip`
    ).join("; ");
  }
  vars.REPORTED = prev.map((c) => c.body).join("\n\n") || "nothing";
  vars.SECTIONS = active.map(([k, s]) =>
    [
      `## ${k}: up to ${s.max} items, more only if critical`,
      ...(s.prompt ? [fill(s.prompt)] : []),
      ...entries.flatMap((e, i) =>
        e.section === k
          ? [`[${i + 1}]${e.priority ? " [P]" : ""} ${e.title} (${e.feed.title}, ${e.published_at.slice(0, 10)}): ${snippet(e.content)}`]
          : []
      ),
    ].join("\n")
  ).join("\n\n");

  const item = {
    type: "object",
    properties: {
      ids: { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 3 },
      importance: { enum: ["critical", "major"] },
      update: { type: "boolean" },
      label: { type: "string" },
      text: { type: "string" },
    },
    required: ["ids", "importance", "update", "label", "text"],
  };
  const res = await call<{ choices: { message: { content: string } }[] }>(CATBOX, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: config.model,
      temperature: 0.3,
      max_tokens: 2048,
      chat_template_kwargs: { enable_thinking: false },
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "digest",
          schema: {
            type: "object",
            properties: Object.fromEntries(active.map(([k, s]) => [k, { type: "array", items: item, maxItems: 2 * s.max }])),
            required: names,
          },
        },
      },
      messages: [
        { role: "system", content: fill(config.systemPrompt) },
        { role: "user", content: fill(config.userPrompt) },
      ],
    }),
  });
  const raw: Record<string, Item[]> = JSON.parse(res.choices[0].message.content);
  if (dry) console.log(JSON.stringify(raw));
  const keep = (l: Item[], max: number) =>
    l.map((i) => ({ ...i, ids: i.ids.filter((n) => entries[n - 1]) }))
      .filter((i) => i.ids.length)
      .filter((i, n, all) => all.findIndex((j) => j.label.toLowerCase() === i.label.toLowerCase()) === n)
      .sort((a, b) => Number(b.importance === "critical") - Number(a.importance === "critical"))
      .filter((i, n) => n < max || i.importance === "critical");
  const digest = active
    .map(([k, s]) => [k, keep(raw[k], s.max)] as const)
    .filter(([, l]) => l.length);
  if (!digest.length) return console.log(`${name}: nothing new`);

  const heads = digest.length > 1;
  let n = 0;
  const cite = (ids: number[]) => ids.map((id) => `<a href="${esc(entries[id - 1].url)}">${++n}</a>`).join(",");
  const mark = (i: Item) => (i.importance === "critical" ? "Alert: " : "") + (i.update ? "↳ " : "") + i.label;
  const body = [
    d.title,
    ...digest.flatMap(([k, l]) => ["", ...(heads ? [cap(k)] : []), ...l.map((i) => `• ${mark(i)} — ${i.text}`)]),
  ].join("\n");
  const html = `<p><b>${esc(d.title)}</b></p>` + digest.map(([k, l]) =>
    (heads ? `<p><b>${cap(k)}</b></p>` : "") +
    `<ul>${l.map((i) => `<li><b>${esc(mark(i))}</b> — ${esc(i.text)}<sup>${cite(i.ids)}</sup></li>`).join("")}</ul>`
  ).join("");
  const top = Math.max(...all.map((e) => e.id));
  await r.send(body, html, { digest: name, cursor: { ...cursor, ...Object.fromEntries(names.map((k) => [k, top])) } });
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
