import { useEffect, useMemo, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { Activity, ArrowRight, ChartNoAxesColumn, Clock3, HeartPulse, LayoutGrid, LogOut, RefreshCw } from "lucide-react";
import { DateControls, DeviceTimeline, Records, exportCsv } from "./journal/JournalView";
import { JournalOverview } from "./journal/JournalOverview";
import { JournalHealth } from "./journal/JournalHealth";
import { BrowserVisits } from "./journal/BrowserVisits";
import { dateInZone, durationLabel, journalClock, timelineScale } from "./journal/model";
import { reviewDay } from "../../shared/activity.mjs";
import type { MonitorDayDto } from "./types/monitor";
import { readJournal } from "./api/monitor";
import "./styles.css";
import "./hosted.css";

const pages = [
  ["overview","概览",LayoutGrid], ["timeline","时间线",Clock3], ["review","每日复盘",ChartNoAxesColumn],
  ["health","身体状态",HeartPulse], ["sync","同步状态",Activity],
] as const;
type Page = typeof pages[number][0];
type Diagnostics = {
  generated_utc_ms:number;
  devices:{ device_id:string; name:string; platform:string; last_seen_utc_ms:number }[];
  latest_activity_ms:number|null;
  health:{latest_hr_ms:number|null};
  backups:{count:number;latest:{mtime_ms:number}|null};
};
const headers = {"X-Koma-Web":"1"};
function currentPage():Page {
  return pages.find(([id])=>id===location.hash.slice(1))?.[0] ?? "overview";
}
async function request(path:string,signal:AbortSignal) {
  const res = await fetch(path,{headers,signal,cache:"no-store",redirect:"error"});
  if (res.status===401) throw new Error("login");
  return res;
}

function Review({day,openHour}:{day:MonitorDayDto;openHour:(h:number)=>void}) {
  const clock = journalClock(day.tz);
  const {activity_stats, app_breakdown} = reviewDay(day);
  const {device_total_ms: total, active_ms: active, duplicate_ms, hourly_active_ms: byHour} = activity_stats;
  const peak = byHour.indexOf(Math.max(...byHour));
  const unlocks=day.swimlanes.flatMap(l=>l.point_events).filter(p=>p.kind==="unlock").length;
  const apps=app_breakdown.slice(0,8);
  return <>
    <div className="day-numbers">
      {Object.entries({"去重活跃":durationLabel(active),"设备累计":durationLabel(total),"重复计时":durationLabel(duplicate_ms),"解锁记录":unlocks+" 次"}).map(([label,value])=>
        <div key={label}><span>{label}</span><strong>{value}</strong></div>)}
    </div>
    <section className="web-panel">
      <h2>分时活跃</h2>
      <p>{active ? "最活跃的时段为 "+peak+":00 – "+(peak+1)+":00，活跃 "+durationLabel(byHour[peak]) : "这一天暂无活跃记录"}</p>
      <div className="day-bars">{byHour.map((ms,h)=><button key={h} type="button" onClick={()=>openHour(h)}
        aria-label={h+" 点活跃 "+durationLabel(ms)+"，查看时间线"} title={h+":00 · "+durationLabel(ms)}>
        <i style={{height:ms/Math.max(3600000,byHour[peak])*100+"%"}}/><span>{h%3===0?h:""}</span></button>)}</div>
      <p>同时使用多台设备时，活跃时间只计算一次。空闲时段不计入。</p>
    </section>
    <section className="web-panel"><h2>应用用时</h2>
      {apps.length===0 && <p>暂无应用记录</p>}
      {apps.map(a=><div className="web-row" key={a.app_name}><span>{a.app_name}</span>
        <meter min={0} max={100} value={a.pct} aria-label={a.app_name+" 占比"}/><b>{durationLabel(a.duration_ms)}</b></div>)}
    </section>
    <BrowserVisits day={day} deviceId="" hour={null} clock={clock}/>
  </>;
}

function Sync({data,stats,zone}:{data:Diagnostics;stats:MonitorDayDto["stats"];zone:string}) {
  const clock = journalClock(zone);
  const rows:[string,number|null,number][]=[
    ...data.devices.filter(d=>d.platform!=="band").map(d=>[d.name+" · 心跳",d.last_seen_utc_ms,5] as [string,number,number]),
    ["最近设备活动",data.latest_activity_ms,15],["手环心率采样",data.health.latest_hr_ms,30],
    ["最近备份",data.backups.latest?.mtime_ms??null,90],
  ];
  return <section className="web-panel"><h2>最近一次更新</h2><p>以下时间均为{zone==="Asia/Shanghai"?"北京时间":zone}，按最近一次记录计算。</p>
    {rows.map(([name,ms,threshold],i)=>{
      const mins=ms ? Math.max(0,Math.floor((data.generated_utc_ms-ms)/60000)):null;
      return <div className="web-row sync-row" key={i}><span>{name}</span>
        <time>{ms?dateInZone(ms,zone)+" "+clock.format(ms):"暂无记录"}</time>
        <b className={mins===null||mins>threshold?"late":""}>{mins===null?"未知":mins<1?"刚刚":mins<60?mins+" 分钟前":Math.floor(mins/60)+" 小时 "+mins%60+" 分前"}</b></div>;
    })}
    <p>记录范围 {stats.first_date} 至 {stats.last_date} · 已保存 {data.backups.count} 份备份</p>
  </section>;
}

function WebApp() {
  const [page,setPage]=useState<Page>(currentPage);
  const [date,setDate]=useState<string|null>(null);
  const [login,setLogin]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [diagnosticsError,setDiagnosticsError]=useState(false);
  const [snapshot,setSnapshot]=useState<MonitorDayDto|null>(null);
  const [diagnostics,setDiagnostics]=useState<Diagnostics|null>(null);
  const [revision,refresh]=useState(0);
  const [device,setDevice]=useState("");
  const [hour,setHour]=useState<number|null>(null);
  const openHour=(h:number)=>{
    setDevice("");
    history.pushState(null,"","#timeline");
    setPage("timeline");
    setHour(h);
    window.scrollTo(0,0);
  };
  const zone=snapshot?.tz ?? "Asia/Shanghai";
  const clock=useMemo(()=>journalClock(zone),[zone]);
  const today=dateInZone(Date.now(),zone);
  const selected=date??today;
  const scale=useMemo(()=>timelineScale(selected,zone),[selected,zone]);
  useEffect(()=>{
    const onHash=()=>{ setPage(currentPage());setHour(null);window.scrollTo(0,0); };
    const update=()=>{if(!document.hidden) refresh(n=>n+1);};
    const timer=setInterval(update,60000);
    window.addEventListener("hashchange",onHash);
    document.addEventListener("visibilitychange",update);
    return ()=>{window.removeEventListener("hashchange",onHash);document.removeEventListener("visibilitychange",update);clearInterval(timer);};
  },[]);
  useEffect(()=>{
    if (page!=="timeline" || !snapshot || snapshot.date!==selected) return;
    const scroller=document.querySelector<HTMLElement>(".web-content .journal-axis-scroll");
    const last=snapshot.swimlanes.flatMap(l=>l.segments).reduce((t,s)=>Math.max(t,s.end_utc_ms),0);
    if(scroller && (last || hour!==null)) {
      const h=hour??Math.min(23,Math.floor(scale(last)));
      const button=scroller.querySelector<HTMLElement>('[data-hour="'+h+'"]');
      if(button) scroller.scrollLeft+=button.getBoundingClientRect().left-scroller.getBoundingClientRect().left-scroller.clientWidth*0.6;
    }
  },[page,selected,hour,snapshot?.date]);
  useEffect(()=>{
    if(login) return;
    const ctrl=new AbortController();
    const timeout=setTimeout(()=>ctrl.abort("timeout"),20000);
    setBusy(true);
    void readJournal("/api/private",selected,path=>request(path,ctrl.signal)).then(day=>{
      if(!ctrl.signal.aborted){setSnapshot(day);setError("");}
    }).catch(e=>{
      if(ctrl.signal.aborted && ctrl.signal.reason!=="timeout")return;
      if(e?.message==="login"){setSnapshot(null);setLogin(true);setError("");}
      else setError("暂时无法读取最新记录，请稍后刷新。");
    }).finally(()=>{clearTimeout(timeout);if(!ctrl.signal.aborted||ctrl.signal.reason==="timeout")setBusy(false);});
    return ()=>{clearTimeout(timeout);ctrl.abort();};
  },[selected,revision,login]);
  useEffect(()=>{
    if(login || page!=="sync") return;
    const ctrl=new AbortController();
    const timeout=setTimeout(()=>ctrl.abort("timeout"),20000);
    setDiagnostics(null);
    void request("/v1/diagnostics",ctrl.signal).then(res=>{
      if(!res.ok) throw new Error("network");
      return res.json();
    }).then(data=>{if(!ctrl.signal.aborted)setDiagnostics(data);}).catch(e=>{
      if(ctrl.signal.aborted && ctrl.signal.reason!=="timeout") return;
      if(e?.message==="login"){setSnapshot(null);setLogin(true);}
      else setDiagnosticsError(true);
    }).finally(()=>clearTimeout(timeout));
    setDiagnosticsError(false);
    return ()=>{clearTimeout(timeout);ctrl.abort();};
  },[page,revision,login]);

  async function session(event?:FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    const form=event?new FormData(event.currentTarget):null;
    const token=String(form?.get("key")??"").trim();
    if(event&&!token)return;
    const query=!form?"?logout=1":form.has("trusted")?"?trusted=1":"";
    const input=event?.currentTarget.elements.namedItem("key");
    if(input instanceof HTMLInputElement) input.value="";
    setBusy(true);
    try {
      const res=await fetch("/v1/web/session"+query,{
        method:"POST",headers:event?{...headers,Authorization:"Bearer "+token}:headers,redirect:"error"
      });
      if(!res.ok){setError(res.status===401?"密钥无效，请使用 Koma 只读密钥。":"请求未完成，请稍后重试。");return;}
      setError("");setSnapshot(null);setLogin(!event);setDate(null);setDevice("");setHour(null);
    }catch{setError("无法连接服务，请检查网络。");}finally{setBusy(false);}
  }

  const bundle=snapshot?.date===selected?{source:"live" as const,day:snapshot}:null;
  if(login) return <main className="journal-frame web-login">
    <form onSubmit={session}>
      <div className="web-wordmark">Koma <small>日々</small></div>
      <h1>查看我的记录</h1>
      <p>在同一天里回看设备活动、网站用时和身体状态。</p>
      <label>只读密钥<input name="key" type="password" required autoComplete="current-password" placeholder="输入 Koma 只读密钥"/></label>
      <label className="web-trust"><input type="checkbox" name="trusted" autoComplete="off" aria-describedby="trust-help"/>信任此设备</label>
      <small id="trust-help">默认登录 12 小时。勾选后可保持登录 30 天，使用时自动续期，最长 180 天。</small>
      {error&&<p role="alert">{error}</p>}
      <button disabled={busy}>进入 Koma <ArrowRight size={16}/></button>
      <small>公用设备请勿勾选，用完请退出。</small>
    </form>
  </main>;
  return <div className="journal-frame web-shell">
    <header className="web-bar"><div>
      <a className="web-wordmark" href="#overview">Koma <small>日々</small></a>
      <nav>{pages.map(([id,label,Icon])=><a key={id} href={"#"+id} aria-current={page===id?"page":undefined}><Icon size={16}/>{label}</a>)}</nav>
      <div className="web-actions"><button aria-label="刷新" title="刷新" disabled={busy} onClick={()=>refresh(n=>n+1)}><RefreshCw size={17}/></button>
      <button onClick={()=>void session()} disabled={busy}><LogOut size={16}/>退出</button></div>
    </div></header>
    <main className={"journal web-content "+(page==="overview"?"journal-overview":"")}>
      <div className="web-heading"><h1>{pages.find(([id])=>page===id)?.[1]}</h1>
      {page!=="sync"&&<DateControls date={selected} today={today} change={d=>{setDate(d);setHour(null);}}/>}</div>
      {error&&<p role="alert">{error}</p>}
      {!bundle&&!error&&<p role="status">正在读取记录…</p>}
      {bundle&&<>
        {page==="overview"&&<JournalOverview bundle={bundle} retentionDays={0} clock={clock} today={today} deviceId={device}
          cloudSnapshotStale={!!error} dateControls={null} onDevice={setDevice}
          onTimeline={id=>{setDevice(id);location.hash="timeline";}} onHealth={()=>location.hash="health"} onData={()=>location.hash="sync"}/>}
        {page==="timeline"&&<>
          <DeviceTimeline day={bundle.day} hour={hour} deviceId={device} onHour={setHour} onDevice={setDevice}
            onReset={()=>{setDevice("");setHour(null);}} scale={scale}/>
          <BrowserVisits day={bundle.day} deviceId={device} hour={hour} clock={clock}/>
          <Records day={bundle.day} hour={hour} deviceId={device} chooseDevice={setDevice} clock={clock} scale={scale}
            exportRecords={entries=>exportCsv(entries,selected,clock)}/>
        </>}
        {page==="review"&&<Review day={bundle.day} openHour={openHour}/>}
        {page==="health"&&<JournalHealth health={bundle.day.health} clock={clock}/>}
        {page==="sync"&&(diagnostics ? <Sync data={diagnostics} stats={bundle.day.stats} zone={zone}/>
          : diagnosticsError ? <p role="alert">暂时无法读取同步状态，请稍后刷新。</p> : <p role="status">正在读取同步状态…</p>)}
      </>}
    </main>
  </div>;
}
createRoot(document.getElementById("root")!).render(<WebApp/>);
