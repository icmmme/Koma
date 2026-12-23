import { Globe, Volume2 } from "lucide-react";
import type { MonitorDayDto } from "../types/monitor";
import { durationLabel } from "./model";
import { dayHours } from "../../../shared/activity.mjs";

function elapsed(ms: number) {
  return ms < 60000 ? Math.max(1, Math.round(ms / 1000)) + " 秒" : durationLabel(ms);
}

export function BrowserVisits({day, deviceId, hour, clock}: {
  day: MonitorDayDto; deviceId: string; hour: number | null; clock: Intl.DateTimeFormat;
}) {
  if (!day.browser_segments?.length) return null;
  const boundaries = dayHours(day.date, day.tz);
  const start = boundaries[hour ?? 0];
  const end = boundaries[hour === null ? 24 : hour + 1];
  const rows = day.browser_segments.filter(s => (!deviceId || deviceId === s.device_id)
    && s.start_utc_ms < end && s.end_utc_ms > start)
    .map(s => ({...s, start: Math.max(start,s.start_utc_ms), end: Math.min(end,s.end_utc_ms)}))
    .sort((a,b) => b.start-a.start);
  if (!rows.length) return null;
  const sites = new Map<string, number>();
  for (const s of rows) sites.set(s.domain,(sites.get(s.domain) ?? 0) + s.end-s.start);
  const top = [...sites].sort((a,b)=>b[1]-a[1]);
  const sum = top.reduce((n,item)=>n+item[1],0);
  return <section className="journal-timeline journal-sites">
    <div className="journal-timeline-head">
      <div><h2><Globe size={19}/>网站使用</h2>
        <p>前台时长已计入浏览器应用用时</p></div>
      <strong>{sites.size} 个站点 · {elapsed(sum)}</strong>
    </div>
    <div className="journal-sites-list">
      {top.map(([domain,ms])=><div key={domain}>
        <span title={domain}>{domain}</span>
        <meter min={0} max={sum} value={ms} aria-label={domain+" 使用占比"}/>
        <b>{elapsed(ms)}</b>
      </div>)}
    </div>
    <details>
      <summary>浏览记录 · {rows.length} 段</summary>
      <div className="journal-sites-list">
        {rows.map(s=><div key={s.device_id+":"+s.start}>
          <time>{clock.format(s.start)} – {clock.format(s.end)}</time>
          <span title={s.title || s.domain}>{s.media_playing && <Volume2 size={13} aria-label="有声"/>}
            {s.domain}{s.title && " · "+s.title}</span>
          <b>{elapsed(s.end-s.start)}</b>
        </div>)}
      </div>
    </details>
  </section>;
}
