export type MonitorViewMode = "public" | "private";

export interface DeviceStatusDto {
  device_id: string;
  name: string;
  platform: string;
  online: boolean;
  last_seen_utc_ms: number;
  battery_pct: number | null;
  is_charging: boolean;
  current_app: string;
  current_title: string;
  is_idle: boolean;
  status: string;
  today_duration_ms: number;
}

export interface HeartRateBucketPointDto {
  bucket_utc_ms: number;
  latest_bpm: number;
  avg_bpm: number;
  min_bpm: number;
  max_bpm: number;
}

export interface SleepSummaryDto {
  duration_min: number;
  deep_min: number;
  light_min: number;
  rem_min: number;
  awake_min: number;
  start_utc_ms: number;
  end_utc_ms: number;
  score: number;
}

export interface HealthSummaryDto {
  date: string;
  steps: number;
  hourly_steps: Record<string, number>;
  hr_latest: number | null;
  hr_latest_utc_ms: number | null;
  hr_min: number | null;
  hr_max: number | null;
  hr_avg: number | null;
  hr_resting: number | null;
  hr_buckets: HeartRateBucketPointDto[];
  spo2_latest: number | null;
  spo2_utc_ms: number | null;
  stress_latest: number | null;
  distance_m: number | null;
  active_calories: number | null;
  band_battery_pct: number | null;
  band_updated_utc_ms: number | null;
  awake_status: "awake" | "asleep" | "unknown";
  sleep: SleepSummaryDto | null;
}

export interface MonitorActivityItemDto {
  id: string;
  device_id: string;
  device_name: string;
  platform: string;
  start_utc_ms: number;
  end_utc_ms: number;
  duration_ms: number;
  hour: number;
  app_name: string;
  title: string;
  category: string;
  plan_name: string;
  is_idle: boolean;
  is_blacklisted: boolean;
}

export interface PointEventDto {
  id: string;
  device_id: string;
  utc_ms: number;
  kind: string;
  label: string;
  detail: string;
}

export interface SwimlaneRowDto {
  device_id: string;
  name: string;
  platform: string;
  segments: MonitorActivityItemDto[];
  point_events: PointEventDto[];
}

export interface HourlyActivityBucketDto {
  hour: number;
  total_ms: number;
  items: MonitorActivityItemDto[];
}

export interface AppBreakdownItemDto {
  app_name: string;
  duration_ms: number;
  pct: number;
}

export interface LocationLogDto {
  id: string;
  device_id: string;
  utc_ms: number;
  lat: number | null;
  lng: number | null;
  accuracy_m: number | null;
  place_name: string;
  redacted_area: string;
}

export interface MonitorOverviewDto {
  mode: MonitorViewMode;
  date: string;
  tz: string;
  generated_utc_ms: number;
  stats: {
    online_devices: number;
    total_devices: number;
    day_total_ms: number;
    overlap_note: boolean;
    span_days: number;
    first_date: string;
    last_date: string;
  };
  devices: DeviceStatusDto[];
  health: HealthSummaryDto;
  recent_activities: MonitorActivityItemDto[];
  app_breakdown: AppBreakdownItemDto[];
}

export interface BrowserVisitDto {
  device_id: string;
  browser: string;
  domain: string;
  title: string;
  media_playing: boolean;
  start_utc_ms: number;
  end_utc_ms: number;
}

export interface MonitorDayDto {
  browser_segments?: BrowserVisitDto[];
  mode: MonitorViewMode;
  date: string;
  tz: string;
  generated_utc_ms: number;
  selected_device_id: string | null;
  devices: DeviceStatusDto[];
  swimlanes: SwimlaneRowDto[];
  hourly_activities: HourlyActivityBucketDto[];
  app_breakdown: AppBreakdownItemDto[];
  locations: LocationLogDto[];
  location_redacted: boolean;
  health: HealthSummaryDto;
}

export interface MonitorBundle {
  source: "live" | "demo";
  overview: MonitorOverviewDto;
  day: MonitorDayDto;
}
