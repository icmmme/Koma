export interface PrivacySettingsDto {
  blacklist_processes: string[];
  blacklist_keywords: string[];
  retention_days: number;
  idle_timeout_minutes?: number;
  launch_at_startup?: boolean;
  cloud_sync_enabled?: boolean;
  cloud_sync_url?: string;
  cloud_device_id?: string;
  cloud_device_name?: string;
  cloud_include_titles?: boolean;
  has_cloud_sync_token?: boolean;
  cloud_sync_token_hint?: string;
}

export type PrivacyPatch = Partial<PrivacySettingsDto> & { cloud_sync_token?: string };

export interface CloudSyncResultDto {
  ok: boolean;
  synced_segments: number;
  message: string;
}

interface JournalActivity {
  start_utc_ms: number;
  end_utc_ms: number;
  app_name: string;
  title: string;
  is_idle: boolean;
  is_blacklisted: boolean;
}

export interface LocalJournalDay {
  date: string;
  first_date: string;
  last_date: string;
  segments: JournalActivity[];
  current: JournalActivity | null;
}

export interface JournalStatus {
  collector: {
    status: "starting" | "running" | "degraded" | "stopped";
    last_signal_ms: number;
    last_write_ms: number;
    error: string | null;
  } | null;
  settings: PrivacySettingsDto;
}
