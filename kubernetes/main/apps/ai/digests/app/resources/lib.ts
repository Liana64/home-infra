const MATRIX = "http://continuwuity-org.matrix.svc.cluster.local:8008/_matrix/client/v3";
const NTFY = "http://ntfy.home.svc.cluster.local";
export const dry = Boolean(Deno.env.get("DRY_RUN"));

export function env(k: string): string {
  const v = Deno.env.get(k);
  if (!v) throw new Error(`missing env ${k}`);
  return v;
}

export async function call<T>(url: string, init: RequestInit = {}, as: "json" | "text" = "json", tries = 3): Promise<T> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(600_000) }).catch((e: Error) => e);
  if (tries > 1 && (res instanceof TypeError || (res instanceof Response && res.status >= 500))) {
    if (res instanceof Response) await res.body?.cancel();
    await new Promise((r) => setTimeout(r, 30_000));
    return call(url, init, as, tries - 1);
  }
  if (res instanceof Error) throw res;
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${url}: ${res.status} ${await res.text()}`);
  return res[as]();
}

export const nws = <T>(url: string) =>
  call<T>(new URL(url, "https://api.weather.gov").href, {
    headers: { "User-Agent": "Catbox (Weather Alerts)", Accept: "application/geo+json" },
  });

export type Period = {
  name: string;
  temperature: number;
  temperatureUnit: string;
  shortForecast: string;
  detailedForecast: string;
  probabilityOfPrecipitation: { value: number | null };
};

export async function forecast(point: string): Promise<Period[]> {
  const { properties } = await nws<{ properties: { forecast: string } }>(`/points/${point}`);
  return (await nws<{ properties: { periods: Period[] } }>(properties.forecast)).properties.periods;
}

export const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export async function room<C extends object>(name: string) {
  const headers = { Authorization: `Bearer ${env("MATRIX_TOKEN")}`, "Content-Type": "application/json" };
  const [{ user_id }, { room_id }] = await Promise.all([
    call<{ user_id: string }>(`${MATRIX}/account/whoami`, { headers }),
    call<{ room_id: string }>(
      `${MATRIX}/directory/room/${encodeURIComponent(`#digest-${name}:${env("MATRIX_SERVER")}`)}`,
      { headers },
    ),
  ]);
  const url = `${MATRIX}/rooms/${encodeURIComponent(room_id)}`;
  return {
    history: async () =>
      (await call<{ chunk: { sender?: string; content: Partial<C> & { body?: string } }[] }>(
        `${url}/messages?dir=b&limit=100`,
        { headers },
      )).chunk.filter((e) => e.sender === user_id).map((e) => e.content),
    send: async (body: string, html: string, content: C) => {
      console.log(body);
      if (dry) return;
      await call(`${url}/send/m.room.message/${name}-${Date.now()}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ msgtype: "m.text", body, format: "org.matrix.custom.html", formatted_body: html, ...content }),
      });
    },
  };
}

export async function notify(title: string, body: string, priority: 3 | 4 = 3): Promise<void> {
  console.warn(`[ntfy p=${priority}] ${title}\n${body}`);
  if (dry) return;
  const token = Deno.env.get("NTFY_TOKEN");
  if (!token) return;
  const topic = Deno.env.get("NTFY_TOPIC") || "alerts";
  try {
    await call(
      `${NTFY}/${encodeURIComponent(topic)}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Title: title,
          Priority: String(priority),
          Tags: "warning,shield",
        },
        body,
      },
      "text",
    );
  } catch (e) {
    console.error("ntfy failed:", e);
  }
}
