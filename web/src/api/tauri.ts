import type { DesktopDockMode, WidgetConceptId } from "../components/widgets/types";

interface TauriEventPayload<T> {
  event: string;
  id: number;
  payload: T;
}

interface TauriInternals {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  transformCallback?: <T = unknown>(callback: (response: T) => void, once?: boolean) => number;
  unregisterCallback?: (id: number) => void;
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
  if (!internals?.invoke) {
    throw new Error(`Tauri runtime unavailable for command: ${cmd}`);
  }
  return internals.invoke<T>(cmd, args);
}

/**
 * Subscribe to a Tauri v2 backend event without requiring @tauri-apps/api.
 * Returns an async unlisten function; safely no-ops outside Tauri runtime.
 */
export async function tauriListen<T = unknown>(
  event: string,
  handler: (payload: T) => void
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  const internals = window.__TAURI_INTERNALS__;
  if (!internals?.transformCallback) {
    return () => {};
  }
  const callbackId = internals.transformCallback<TauriEventPayload<T>>((evt) => {
    handler(evt?.payload as T);
  });
  try {
    const eventId = await internals.invoke<number>("plugin:event|listen", {
      event,
      target: { kind: "Any" },
      handler: callbackId,
    });
    return () => {
      void internals
        .invoke<void>("plugin:event|unlisten", { event, eventId })
        .catch(() => {});
      internals.unregisterCallback?.(callbackId);
    };
  } catch {
    internals.unregisterCallback?.(callbackId);
    return () => {};
  }
}

export interface UpdateInfo {
  available: boolean;
  current_version: string;
  version: string | null;
  body: string | null;
  date: string | null;
}

export const desktopApi = {
  isDesktop: isTauriRuntime,

  async openMainPanel(): Promise<void> {
    if (!isTauriRuntime()) return;
    await tauriInvoke<void>("open_main_panel");
  },

  async setDockMode(mode: DesktopDockMode, width: number, height: number): Promise<void> {
    if (!isTauriRuntime()) return;
    await tauriInvoke<void>("set_widget_dock_mode", { mode, width, height });
  },

  async setAlwaysOnTop(enabled: boolean): Promise<void> {
    if (!isTauriRuntime()) return;
    await tauriInvoke<void>("set_widget_always_on_top", { enabled });
  },

  async resizeWidget(width: number, height: number, anchorRight?: boolean): Promise<void> {
    if (!isTauriRuntime()) return;
    await tauriInvoke<void>("resize_widget_window", {
      width,
      height,
      anchorRight: Boolean(anchorRight),
    });
  },

  async syncSkin(skin: WidgetConceptId, width: number, height: number): Promise<void> {
    if (!isTauriRuntime()) return;
    await tauriInvoke<void>("sync_widget_skin", { skin, width, height });
  },

  async startDragging(): Promise<void> {
    if (!isTauriRuntime()) return;
    await tauriInvoke<void>("start_widget_drag");
  },

  async startMainDrag(): Promise<void> {
    if (!isTauriRuntime()) return;
    await tauriInvoke<void>("start_main_drag");
  },

  async minimizeMain(): Promise<void> {
    if (!isTauriRuntime()) return;
    await tauriInvoke<void>("minimize_main_panel");
  },

  async toggleMaximizeMain(): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return await tauriInvoke<boolean>("toggle_maximize_main_panel");
  },

  async hideMain(): Promise<void> {
    if (!isTauriRuntime()) return;
    await tauriInvoke<void>("hide_main_panel");
  },

  async getAppVersion(): Promise<string> {
    if (!isTauriRuntime()) return "0.2.1";
    return await tauriInvoke<string>("get_app_version");
  },

  async checkForUpdate(): Promise<UpdateInfo> {
    if (!isTauriRuntime()) {
      return {
        available: false,
        current_version: "0.2.1",
        version: null,
        body: null,
        date: null,
      };
    }
    return await tauriInvoke<UpdateInfo>("check_for_update");
  },

  async installUpdate(): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return await tauriInvoke<boolean>("install_update");
  },

  async setDarkroomTimer(minutes: number): Promise<number> {
    if (!isTauriRuntime()) return 0;
    return await tauriInvoke<number>("set_darkroom_timer", { minutes });
  },
};
