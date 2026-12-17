import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { useTranslation } from "../../i18n";
import {
  clearNtfyNotifications,
  getNtfyState,
  listenNtfyChanged,
  openNtfyTopic,
  setNtfyConfig,
  setNtfyEnabled,
  setNtfyTopicMuted,
  type NtfySnapshot,
} from "./api";

const EMPTY_SNAPSHOT: NtfySnapshot = {
  revision: 0,
  enabled: false,
  status: "disabled",
  items: [],
  error: null,
  config: {
    enabled: false,
    server: "https://ntfy.ccnas.top:47777",
    topics: [],
    muted: [],
    token: null,
  },
};

type PreviewState = { id: string; expiresAt: number };

export function useNtfy(canPreview: boolean, previewMs: number) {
  const t = useTranslation();
  const [snapshot, setSnapshot] = useState<NtfySnapshot>(EMPTY_SNAPSHOT);
  const [busy, setBusy] = useState(isTauri);
  const [actionError, setActionError] = useState<string | null>(null);
  const [previewWindow, setPreviewWindow] = useState<PreviewState | null>(null);
  const canPreviewRef = useRef(canPreview);
  const revisionRef = useRef(-1);
  const actionPending = useRef(false);
  // The preview duration comes from the island's settings; read it through a ref so a settings
  // change never re-subscribes the change listener.
  const previewMsRef = useRef(previewMs);

  useLayoutEffect(() => {
    canPreviewRef.current = canPreview;
    previewMsRef.current = previewMs;
    if (!canPreview) {
      setPreviewWindow(null);
    }
  }, [canPreview, previewMs]);

  const acceptSnapshot = useCallback((next: NtfySnapshot) => {
    if (next.revision < revisionRef.current) return false;
    revisionRef.current = next.revision;
    setSnapshot(next);
    return true;
  }, []);

  useEffect(() => {
    if (!isTauri()) {
      setBusy(false);
      return;
    }
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      unlisten = await listenNtfyChanged(({ payload }) => {
        if (cancelled) return;
        // A live snapshot proves the Rust service is up and talking to us, so any
        // stale "ntfy 服务尚未就绪" left over from a startup race is no longer true.
        if (acceptSnapshot(payload.snapshot)) {
          setActionError(null);
        }
        if (
          payload.newestId &&
          payload.snapshot.enabled &&
          payload.windowVisible &&
          canPreviewRef.current
        ) {
          setPreviewWindow({ id: payload.newestId, expiresAt: Date.now() + previewMsRef.current });
        }
      });
      if (cancelled) {
        unlisten();
        return;
      }
      try {
        acceptSnapshot(await getNtfyState());
      } catch {
        // The change listener above already fed us a live snapshot if the service
        // came up; a one-off failure here is a startup race, not a real outage.
        if (!cancelled) {
          try {
            await new Promise((resolve) => setTimeout(resolve, 800));
            if (!cancelled) acceptSnapshot(await getNtfyState());
          } catch {
            /* leave actionError for the UI to surface */
          }
        }
      }
    })()
      .catch((error: unknown) => {
        if (!cancelled) setActionError(String(error));
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [acceptSnapshot, t.ntfy.desktopOnly]);

  useEffect(() => {
    if (!previewWindow) return;
    // Like QQ / WeChat, the preview simply expires; the island's own
    // CollapsedMessageContent handles the outgoing transition.
    const remain = Math.max(0, previewWindow.expiresAt - Date.now());
    const timer = window.setTimeout(() => setPreviewWindow(null), remain);
    return () => window.clearTimeout(timer);
  }, [previewWindow]);

  const run = useCallback(
    async (action: () => Promise<void>) => {
      if (actionPending.current) return false;
      if (!isTauri()) {
        setActionError(t.ntfy.desktopOnly);
        return false;
      }
      actionPending.current = true;
      setBusy(true);
      setActionError(null);
      try {
        await action();
        return true;
      } catch (error) {
        setActionError(String(error));
        return false;
      } finally {
        actionPending.current = false;
        setBusy(false);
      }
    },
    [t.ntfy.desktopOnly],
  );

  const setEnabled = useCallback(
    (enabled: boolean) =>
      run(async () => {
        acceptSnapshot(await setNtfyEnabled(enabled));
        if (!enabled) setPreviewWindow(null);
      }),
    [acceptSnapshot, run],
  );

  const saveConfig = useCallback(
    (server: string, topics: string[], token: string | null) =>
      run(async () => {
        acceptSnapshot(await setNtfyConfig(server, topics, token));
      }),
    [acceptSnapshot, run],
  );

  const clear = useCallback(
    () =>
      run(async () => {
        acceptSnapshot(await clearNtfyNotifications());
        setPreviewWindow(null);
      }),
    [acceptSnapshot, run],
  );

  const openTopic = useCallback(
    (topic: string, server?: string) =>
      run(async () => {
        await openNtfyTopic(topic, server);
      }),
    [run],
  );

  const toggleMute = useCallback(
    (topic: string) =>
      run(async () => {
        const muted = !snapshot.config.muted.includes(topic);
        acceptSnapshot(await setNtfyTopicMuted(topic, muted));
      }),
    [acceptSnapshot, run, snapshot.config.muted],
  );

  const preview = previewWindow
    ? snapshot.items.find((item) => item.id === previewWindow.id) ?? null
    : null;

  return {
    snapshot,
    busy,
    actionError,
    preview,
    // Timestamp (ms) when this preview popped, so the island can rank it
    // against QQ / WeChat / mail previews in latestMessagePreview.
    previewReceivedAt: previewWindow ? previewWindow.expiresAt - previewMsRef.current : null,
    muted: snapshot.config.muted,
    setEnabled,
    saveConfig,
    clear,
    openTopic,
    toggleMute,
  };
}

export type NtfyController = ReturnType<typeof useNtfy>;
