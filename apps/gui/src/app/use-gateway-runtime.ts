import { useCallback, useEffect, useRef, useState } from "react";
import { applyWikiChange, bumpWikiRevision } from "@/features/wiki/wiki-state";
import { applyAcpEvent, bumpAcpRevision, refreshAcpOverview } from "@/features/acp";
import type { DisplaySettings } from "@/features/agent";
import { GatewayHttpError, gatewayRequest, loginGateway, logoutGateway, probeGateway, startGatewayEvents } from "@/gateway";
import type { GatewayFrame, StateSnapshot } from "@/types";
import i18n from "@/i18n";
import { appAlert } from "@/app/app-alert-dialog";

export type FrameLogEntry = { seq: number; kind: string; summary: string; time: number };

/** Gateway notices surfaced in the workbench. */
export type NoticeEntry = { seq: number; data: unknown; time: number };

const FRAME_LOG_LIMIT = 200;
const NOTICE_LIMIT = 100;

/** Text/Thinking deltas never land in the event log. */
function isDeltaOnlyFrame(frame: GatewayFrame): boolean {
  if (frame.kind === "acp") {
    const k = frame.data?.kind;
    return k === "message_chunk" || k === "thought_chunk";
  }
  if (frame.kind !== "agent") return false;
  const event = frame.data?.event;
  return event !== null && typeof event === "object"
    && (event.TextDelta !== undefined || event.ThinkingDelta !== undefined || event.Compact?.event?.CompactSummaryDelta !== undefined);
}

function frameSummary(frame: GatewayFrame): string {
  if (frame.kind === "agent") {
    const event = frame.data?.event ?? {};
    const key = Object.keys(event)[0] ?? "event";
    const value = event[key];
    // Transcript-echoed payloads (the user's own prompt, error text) are
    // rendered verbatim in the transcript — the event log records the
    // fact, not the content.
    const detail = value !== null && typeof value === "object"
      || key === "UserMessageAcknowledged"
      || key === "Error"
      ? ""
      : ` ${String(value).slice(0, 60)}`;
    return `${key}${detail} · ${frame.data?.agent ?? ""}`;
  }
  if (frame.kind === "host") {
    const data = frame.data ?? {};
    return `${data.kind ?? "host"} ${data.path ?? data.info?.path ?? ""}`;
  }
  if (frame.kind === "notice") {
    const data = frame.data ?? {};
    return Object.keys(data).join(",") || "notice";
  }
  if (frame.kind === "wiki") return `wiki ${frame.data?.kind ?? ""}`;
  if (frame.kind === "acp") return `acp ${frame.data?.kind ?? ""}`;
  return "events lag — resuming";
}

const defaultDisplay: DisplaySettings = {
  collapse_thinking: false,
  collapse_tool_calls: false,
  collapse_tool_results: false,
};

export function useGatewayRuntime() {
  const [booting, setBooting] = useState(true);
  const [connected, setConnected] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [needsLogin, setNeedsLogin] = useState(false);
  const [loginToken, setLoginToken] = useState("");
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [display, setDisplay] = useState<DisplaySettings>(defaultDisplay);
  const [frameLog, setFrameLog] = useState<FrameLogEntry[]>([]);
  const [notices, setNotices] = useState<NoticeEntry[]>([]);

  const hydrate = useCallback(async () => {
    try {
      const probe = await probeGateway();
      if (!probe.running) throw new Error(i18n.t("workbench:runtime.unauthenticated", { addr: probe.addr }));
      const snapshot: StateSnapshot = await gatewayRequest("GET", "/state");
      setDisplay(snapshot.display_settings ?? defaultDisplay);
      setConnected(true);
      setConnectionError(null);
      setBooting(false);
      void refreshAcpOverview({ silent: true });
      await startGatewayEvents(snapshot.last_seq, {
        onFrame: (frame) => {
          if (!isDeltaOnlyFrame(frame)) {
            const time = Date.now();
            const entry = { seq: frame.seq, kind: frame.kind, summary: frameSummary(frame), time };
            setFrameLog(current => [...current.slice(-(FRAME_LOG_LIMIT - 1)), entry]);
            if (frame.kind === "notice") {
              const notice = { seq: frame.seq, data: frame.data, time };
              setNotices(current => [...current.slice(-(NOTICE_LIMIT - 1)), notice]);
            }
          }
          if (frame.kind === "wiki") applyWikiChange(frame.data);
          if (frame.kind === "acp") applyAcpEvent(frame.data);
          if (frame.kind === "lag") {
            bumpWikiRevision();
            bumpAcpRevision();
            void hydrateRef.current();
          }
        },
        onStatus: (status) => {
          setConnected(status !== "disconnected");
          if (status === "reconnected") void hydrateRef.current();
        },
      });
    } catch (cause) {
      setConnected(false);
      const unauthorized = cause instanceof GatewayHttpError && cause.status === 401;
      setNeedsLogin(unauthorized);
      setConnectionError(unauthorized ? i18n.t("workbench:runtime.needToken") : String(cause));
      setBooting(false);
    }
  }, []);
  const hydrateRef = useRef(hydrate);
  hydrateRef.current = hydrate;

  const submitLogin = async () => {
    const token = loginToken.trim();
    if (!token || loginBusy) return;
    setLoginBusy(true);
    setLoginError(null);
    try {
      await loginGateway(token);
      setLoginToken("");
      setNeedsLogin(false);
      await hydrateRef.current();
    } catch (cause) {
      setLoginError(String(cause));
    } finally {
      setLoginBusy(false);
    }
  };

  const logout = async () => {
    await logoutGateway();
    setNeedsLogin(true);
    setConnected(false);
  };

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  const saveDisplay = async (key: keyof DisplaySettings, next: boolean) => {
    const previous = display[key];
    setDisplay((current) => ({ ...current, [key]: next }));
    try {
      await gatewayRequest("PUT", "/settings", { key, value: next ? "1" : "0" });
    } catch (cause) {
      setDisplay((current) => ({ ...current, [key]: previous }));
      void appAlert({ title: i18n.t("common:alert.operationFailed"), description: String(cause), destructive: true });
    }
  };

  return {
    booting, connected, connectionError, needsLogin, loginToken, setLoginToken, loginError, loginBusy, submitLogin, logout,
    display, saveDisplay, toggleDisplay: (key: keyof DisplaySettings) => saveDisplay(key, !display[key]),
    frameLog, notices,
  };
}
