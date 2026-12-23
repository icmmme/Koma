import type { CloudSyncResultDto, JournalStatus, LocalJournalDay, PrivacyPatch, PrivacySettingsDto } from "../types/journal";
import type { MonitorDayDto } from "../types/monitor";
import { tauriInvoke } from "./tauri";

export const bridge = {
  getJournalStatus(): Promise<JournalStatus> {
    return tauriInvoke<JournalStatus>("get_journal_status");
  },
  async getJournalDay(date: string | null): Promise<LocalJournalDay> {
    return tauriInvoke<LocalJournalDay>("get_journal_day", { date });
  },

  async savePrivacySettings(partial: PrivacyPatch): Promise<PrivacySettingsDto> {
    return tauriInvoke<PrivacySettingsDto>("save_privacy_settings", { partial });
  },

  async triggerCloudSyncNow(): Promise<CloudSyncResultDto> {
    return tauriInvoke<CloudSyncResultDto>("trigger_cloud_sync_now");
  },

  fetchCloudMonitorBundle(date: string | null): Promise<MonitorDayDto> {
    return tauriInvoke<MonitorDayDto>("fetch_cloud_monitor_bundle", { date });
  },

  async openDataFolder(): Promise<void> {
    await tauriInvoke<void>("open_data_folder");
  },
};
