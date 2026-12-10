import config from "./weather.json" with { type: "json" };
import { esc, forecast, nws, room } from "./lib.ts";

type Place = { name: string; point: string; rain?: boolean };
type Alert = { id: string; event: string; headline: string; references: { identifier: string }[] };
type Memory = { alerts: Record<string, string> };

const places = config.places as Place[];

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
  const found = (await Promise.all(
    places.map(async (p) =>
      (await nws<{ features: { properties: Alert }[] }>(`/alerts/active?point=${p.point}`)).features
        .map(({ properties: a }) => ({ ...a, place: p.name, point: p.point }))
    ),
  )).flat().filter((a) => events.has(a.event) && !sent[a.id] && !a.references.some((x) => sent[x.identifier] === a.event));
  if (!found.length) return console.log("weather: no new alerts");
  await post(
    found.map((a) => line(a.place, a.point, `Alert: ${a.event}`, a.headline)),
    Object.fromEntries(found.map((a) => [a.id, a.event])),
  );
}

async function rain() {
  const found = (await Promise.all(
    places.filter((p) => p.rain).map(async (p) => {
      const [today] = await forecast(p.point);
      return (today.probabilityOfPrecipitation.value ?? 0) >= config.rainThreshold
        ? [line(p.name, p.point, today.name, today.detailedForecast)]
        : [];
    }),
  )).flat();
  if (!found.length) return console.log("weather: no rain");
  await post(found, {});
}

const modes: Record<string, () => Promise<void>> = { alerts, rain };
const mode = modes[Deno.args[0]];
if (!mode) throw new Error(`usage: weather.ts ${Object.keys(modes).join("|")}`);
await mode();
