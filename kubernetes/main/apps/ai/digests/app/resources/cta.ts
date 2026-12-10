import config from "./cta.json" with { type: "json" };
import { call, esc, room } from "./lib.ts";

type Many<T> = T | T[] | null | undefined;
type Alert = {
  AlertId: string;
  Headline: string;
  ShortDescription: string;
  SeverityScore: string;
  MajorAlert: string;
  AlertURL: { "#cdata-section": string };
  ImpactedService: { Service: Many<{ ServiceId: string }> };
};
type Memory = { cta: string[] };

const API = "https://lapi.transitchicago.com/api/1.0/alerts.aspx?outputType=JSON&activeonly=true&accessibility=false&planned=false";
const list = <T>(x: Many<T>): T[] => (x == null ? [] : Array.isArray(x) ? x : [x]);
const routes = new Set(config.routes);

const { CTAAlerts } = await call<{ CTAAlerts: { Alert: Many<Alert> } }>(API);
const r = await room<Memory>("chicago");
const seen = new Set((await r.history()).flatMap((c) => c.cta ?? []));
const found = list(CTAAlerts.Alert).filter((a) =>
  !seen.has(a.AlertId) &&
  (a.MajorAlert === "1" ||
    (Number(a.SeverityScore) >= config.minSeverity && list(a.ImpactedService.Service).some((s) => routes.has(s.ServiceId))))
);
if (!found.length) {
  console.log("cta: no new alerts");
} else {
  await r.send(
    found.map((a) => `Alert: ${a.Headline}: ${a.ShortDescription.trim()}`).join("\n"),
    found.map((a) =>
      `<p><b>Alert: <a href="${esc(a.AlertURL["#cdata-section"])}">${esc(a.Headline)}</a></b>: ${esc(a.ShortDescription.trim())}</p>`
    ).join(""),
    { cta: found.map((a) => a.AlertId) },
  );
}
