import { useCallback, useEffect, useRef, useState } from "react";
import { applyWikiChange, bumpWikiRevision } from "@/features/wiki/wiki-state";
import { applyAcpEvent, bumpAcpRevision, refreshAcpOverview } from "@/features/acp";
import type { DisplaySettings } from "@/features/agent";
import { GatewayHttpError, gatewayRequest, loginGateway, logoutGateway, probeGateway, startGatewayEvents } from "@/gateway";
import type { GatewayFrame, StateSnapshot } from "@/types";
import i18n from "@/i18n";
import { appAlert } from "@/app/app-alert-dialog";

export type FrameLogEntry = { seq: number; kind: string; summary: string; time: number };

const FRAME_LOG_LIMIT = 200;

function isDeltaOnlyFrame(frame: GatewayFrame): boolean {
  const kind = frame.data?.kind;
  return frame.kind === "acp" && (kind === "message_chunk" || kind === "thought_chunk");
}

function frameSummary(frame: GatewayFrame): string {
  return frame.kind === "lag" ? "events lag — resuming" : `${frame.kind} ${frame.data?.kind ?? ""}`;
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
    frameLog,
  };
}
