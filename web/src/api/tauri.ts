interface TauriInternals {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && typeof window.__TAURI_INTERNALS__?.invoke === "function";
}

export async function tauriInvoke<T>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<T> {
  const internals = window.__TAURI_INTERNALS__;
  if (!internals?.invoke) throw new Error(`Tauri runtime unavailable for command: ${cmd}`);
  return internals.invoke<T>(cmd, args);
}

export interface UpdateInfo {
  available: boolean;
  current_version: string;
  version: string | null;
  body: string | null;
  date: string | null;
}

export const desktopApi = {
  startMainDrag: () => tauriInvoke<void>("start_main_drag"),
  minimizeMain: () => tauriInvoke<void>("minimize_main_panel"),
  toggleMaximizeMain: () => tauriInvoke<boolean>("toggle_maximize_main_panel"),
  closeMain: () => tauriInvoke<void>("close_main_panel"),
  getAppVersion: () => tauriInvoke<string>("get_app_version"),
  checkForUpdate: () => tauriInvoke<UpdateInfo>("check_for_update"),
  installUpdate: () => tauriInvoke<boolean>("install_update"),
};
