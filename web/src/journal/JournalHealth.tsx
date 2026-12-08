import { Activity, Footprints, HeartPulse, Moon } from "lucide-react";
import type { HealthSummaryDto } from "../types/monitor";
import { durationLabel, hourlyStepCounts, hourLabel, measurementTime, usableSteps } from "./model";

const number = new Intl.NumberFormat("zh-CN");

export function JournalHealth({ health, clock }: { health: HealthSummaryDto; clock: Intl.DateTimeFormat }) {
  const { date, sleep, hr_latest, hr_latest_utc_ms, hr_min, hr_max, spo2_latest, spo2_utc_ms, stress_latest, distance_m } = health;
  const latest = health.band_updated_utc_ms;
  const stepsRecorded = usableSteps(health);
  const hourly = hourlyStepCounts(health);
  const coveredHours = hourly.filter((count) => count !== undefined).length;
  const peak = Math.max(1, ...hourly.map((count) => count ?? 0));
  const hasRange = hr_min !== null && hr_max !== null;
  const hasRecords = stepsRecorded || distance_m !== null || sleep !== null || hr_latest !== null
    || hasRange || spo2_latest !== null || stress_latest !== null;

  return (
    <section className="journal-health-expanded" aria-labelledby="journal-health-title">
      <header className="journal-note-heading">
        <h2 id="journal-health-title"><HeartPulse size={18} aria-hidden="true" /> 身体记录</h2>
        {hasRecords && latest !== null && <span>手环 · 最近记录 <time dateTime={new Date(latest).toISOString()}>
          {measurementTime(latest, date, clock)}</time></span>}
      </header>
      {!hasRecords ? <p className="journal-empty" role="status">所选日期暂无身体记录</p> : (
        <div className="health-daily">
          <section className="health-daily-activity" aria-labelledby="health-daily-activity-title">
            <div>
              <h3 id="health-daily-activity-title"><Footprints size={16} aria-hidden="true" /> 当日活动</h3>
              {stepsRecorded ? <p className="health-daily-step-total"><strong>{number.format(health.steps)}</strong> 步</p>
                : <p className="health-daily-unavailable">暂无步数记录</p>}
              {distance_m !== null && <p className="health-daily-note">步行距离 <span>{number.format(distance_m)} 米</span></p>}
            </div>
            {coveredHours > 0 && (
              <figure className="health-daily-chart">
                <figcaption><span>每小时步数</span><span>{coveredHours} 个时段有记录</span></figcaption>
                <div className="health-daily-bars" role="img" aria-label={`全天每小时步数分布，${coveredHours} 个时段有记录`}>
                  {hourly.map((count, hour) => (
                    <span key={hour} aria-hidden="true"
                      title={`${hourLabel(hour)} · ${count === undefined ? "暂无记录" : `${number.format(count)} 步`}`}>
                      {count !== undefined && <i style={{ height: `${count / peak * 100}%` }} />}
                    </span>
                  ))}
                </div>
                <div className="health-daily-axis" aria-hidden="true">
                  <span>00</span><span>06</span><span>12</span><span>18</span><span>24</span>
                </div>
              </figure>
            )}
          </section>

          <div className="health-daily-side">
            <section aria-labelledby="health-daily-sleep-title">
              <h3 id="health-daily-sleep-title"><Moon size={16} aria-hidden="true" /> 睡眠记录</h3>
              {sleep ? <>
                <p className="health-daily-sleep-total"><strong>{durationLabel(sleep.duration_min * 60_000)}</strong> <span>实睡</span></p>
                <p className="health-daily-note">{measurementTime(sleep.start_utc_ms, date, clock)} – {measurementTime(sleep.end_utc_ms, date, clock)}</p>
              </> : <p className="health-daily-unavailable">暂无睡眠记录</p>}
            </section>
            <section className="health-daily-measurements" aria-labelledby="health-daily-measurements-title">
              <h3 id="health-daily-measurements-title"><Activity size={16} aria-hidden="true" /> 最近测量</h3>
              <dl>
                <div className="health-daily-heart">
                  <dt>心率</dt>
                  <dd>{hr_latest === null ? <span className="health-daily-note">—</span> : <><strong>{hr_latest}</strong> 次/分</>}</dd>
                  {hr_latest !== null && hr_latest_utc_ms !== null && <dd className="health-daily-note health-daily-measured-at">
                    <time dateTime={new Date(hr_latest_utc_ms).toISOString()}>{measurementTime(hr_latest_utc_ms, date, clock)}</time> 采样</dd>}
                  {hasRange && <dd className="health-daily-note health-daily-range">当日范围 {hr_min}–{hr_max} 次/分</dd>}
                </div>
                <div className="health-daily-reading">
                  <dt>血氧</dt><dd>{spo2_latest === null ? <span className="health-daily-note">—</span> : <strong>{spo2_latest}%</strong>}</dd>
                  {spo2_latest !== null && spo2_utc_ms !== null && <dd className="health-daily-note">
                    <time dateTime={new Date(spo2_utc_ms).toISOString()}>{measurementTime(spo2_utc_ms, date, clock)}</time> 采样</dd>}
                </div>
                <div className="health-daily-reading">
                  <dt>压力指数</dt><dd>{stress_latest === null ? <span className="health-daily-note">—</span> : <strong>{stress_latest}</strong>}</dd>
                </div>
              </dl>
            </section>
          </div>
        </div>
      )}
    </section>
  );
}
