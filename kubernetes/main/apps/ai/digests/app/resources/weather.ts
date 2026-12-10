import config from "./weather.json" with { type: "json" };
import { call, esc, room } from "./lib.ts";

type Place = { point: string; rain?: boolean };
type Alert = { id: string; event: string; headline: string; references: { identifier: string }[] };
type Period = { name: string; detailedForecast: string; probabilityOfPrecipitation: { value: number | null } };
type Memory = { alerts: Record<string, string> };

const nws = <T>(url: string) =>
  call<T>(new URL(url, "https://api.weather.gov").href, {
    headers: { "User-Agent": "Catbox (Weather Alerts)", Accept: "application/geo+json" },
  });
const places = Object.entries(config.places as Record<string, Place>);

function line(place: string, point: string, title: string, text: string) {
  const [lat, lon] = point.split(",");
  const link = `https://forecast.weather.gov/MapClick.php?lat=${lat}&lon=${lon}`;
  return {
    body: `${title} — ${place}: ${text}`,
    html: `<p><b>${esc(title)}</b> — <a href="${esc(link)}">${esc(place)}</a>: ${esc(text)}</p>`,
  };
}

async function post(lines: { body: string; html: string }[], alerts: Memory["alerts"]) {
  const r = await room<Memory>("weather");
  await r.send(lines.map((l) => l.body).join("\n"), lines.map((l) => l.html).join(""), { alerts });
}

async function alerts() {
  const sent: Memory["alerts"] = Object.assign({}, ...(await (await room<Memory>("weather")).history()).map((c) => c.alerts));
  const events = new Set(config.events);
  const found = (await Promise.all(places.map(async ([place, p]) =>
    (await nws<{ features: { properties: Alert }[] }>(`/alerts/active?point=${p.point}`)).features
      .map(({ properties: a }) => ({ ...a, place, point: p.point }))
  ))).flat().filter((a) =>
    events.has(a.event) && !sent[a.id] && !a.references.some((x) => sent[x.identifier] === a.event)
  );
  if (!found.length) return console.log("weather: no new alerts");
  await post(
    found.map((a) => line(a.place, a.point, `⚠ ${a.event}`, a.headline)),
    Object.fromEntries(found.map((a) => [a.id, a.event])),
  );
}

async function rain() {
  const found = (await Promise.all(places.filter(([, p]) => p.rain).map(async ([place, p]) => {
    const { properties } = await nws<{ properties: { forecast: string } }>(`/points/${p.point}`);
    const [today] = (await nws<{ properties: { periods: Period[] } }>(properties.forecast)).properties.periods;
    return (today.probabilityOfPrecipitation.value ?? 0) >= config.rainThreshold
      ? [line(place, p.point, `☂ ${today.name}`, today.detailedForecast)]
      : [];
  }))).flat();
  if (!found.length) return console.log("weather: no rain");
  await post(found, {});
}

const modes: Record<string, () => Promise<void>> = { alerts, rain };
const mode = modes[Deno.args[0]];
if (!mode) throw new Error(`usage: weather.ts ${Object.keys(modes).join("|")}`);
await mode();
