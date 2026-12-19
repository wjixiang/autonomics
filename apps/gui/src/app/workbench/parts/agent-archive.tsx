import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { AgentTranscript } from "@/features/agent";
import { GatewayHttpError, gatewayRequest } from "@/gateway";
import { parseContextMessage, serializeContext } from "@/features/context";
import type { BackendMessage, ChatItem, ContextInfo, StoredAgent } from "@/types";
import { useWorkbenchRuntime } from "../runtime-context";

let itemSequence = 0;
function makeItem(
  role: ChatItem["role"],
  text: string,
  kind?: ChatItem["kind"],
  origin?: { tag: "system" | "agent"; from?: string },
): ChatItem {
  itemSequence += 1;
  return {
    id: itemSequence,
    role,
    text,
    kind,
    origin: origin?.tag,
    originFrom: origin?.from,
    time: Date.now(),
  };
}

/** Normalize a backend MessageOrigin (bare tag or {agent:{path}}) into the
 *  item-level shape; undefined for user-authored content. */
function normalizeOrigin(
  origin: unknown,
): { tag: "system" | "agent"; from?: string } | undefined {
  if (origin == null || origin === "user") return undefined;
  if (typeof origin === "string") {
    return origin === "agent" ? { tag: "agent" } : { tag: "system" };
  }
  const path = (origin as { agent?: { path?: unknown } }).agent?.path;
  if (typeof path === "string") return { tag: "agent", from: path };
  return { tag: "system" };
}

function convertMessage(message: any): ChatItem[] {
  const output: ChatItem[] = [];
  // Non-user origins (delegations, background notices, harness feedback)
  // ride in user-role messages on the wire; surface them as system items.
  const origin = message.role === "user" ? normalizeOrigin(message.origin) : undefined;
  const textRole: ChatItem["role"] =
    message.role === "user" ? (origin ? "system" : "user") : "assistant";
  let text = "";
  const pushText = () => {
    if (text) output.push(makeItem(textRole, text, undefined, origin));
    text = "";
  };
  for (const block of message.content ?? []) {
    if (block.type === "text") text += block.text ? `${text ? "\n" : ""}${block.text}` : "";
    else if (block.type === "thinking") output.push(makeItem("thinking", block.thinking ?? "", "thinking"));
    else if (block.type === "tool_use") output.push(makeItem("tool", `${block.name}: ${JSON.stringify(block.input)}`, "tool_call"));
    else if (block.type === "tool_result") {
      // Backend content is ToolResultContent: a string, an arbitrary JSON
      // value, or a list of text/image blocks. Text blocks join; images
      // leave a marker; other values serialize so the renderer can parse.
      const content = block.content;
      const resultText = typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((item: any) => (item?.type === "text" ? item.text : `[${item?.type ?? "block"}]`)).join("\n")
          : content == null
            ? ""
            : JSON.stringify(content);
      const item = makeItem("tool", `${block.is_error ? "ERR" : "OK"} ${resultText}`, "tool_result");
      output.push(item);
    }
  }
  if (textRole === "user") {
    const attached = parseContextMessage(text);
    const images = (message.content ?? []).filter((block: any) => block.type === "image" && block.source?.type === "base64");
    if (attached && images.length) {
      let index = 0;
      text = attached.text + serializeContext(attached.resources.map(resource => {
        if (resource.kind !== "image" || resource.content !== "[图片已作为图像附件发送]") return resource;
        const source = images[index++]?.source;
        return source && /^image\/(png|jpeg|webp|gif)$/.test(source.media_type)
          ? { ...resource, content: `data:${source.media_type};base64,${source.data}` } : resource;
      }));
    }
  }
  pushText();
  for (const item of output) item.fromHistory = true;
  return output;
}

export function AgentArchiveList({ onSelect, disabled }: {
  onSelect: (agent: StoredAgent) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation("workbench");
  const [query, setQuery] = useState("");
  const [agents, setAgents] = useState<StoredAgent[]>([]);
  const [status, setStatus] = useState<"loading" | "loaded" | "failed">("loading");

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ q: query.trim(), limit: "100" });
    setStatus("loading");
    void gatewayRequest("GET", `/storage/agents?${params}`, undefined, { signal: controller.signal })
      .then((records: StoredAgent[]) => {
        if (controller.signal.aborted) return;
        setAgents(records);
        setStatus("loaded");
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus("failed");
      });
    return () => controller.abort();
  }, [query]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden p-3">
      <Input aria-label={t("archive.search")} placeholder={t("archive.search")} value={query} onChange={(event) => setQuery(event.target.value)} />
      {status === "loading" && <p role="status" className="text-sm text-muted-foreground">{t("archive.loading")}</p>}
      {status === "failed" && <p role="alert" className="text-sm text-destructive">{t("archive.loadFailed")}</p>}
      {status === "loaded" && (agents.length ? (
        <ul className="min-h-0 flex-1 overflow-auto">
          {agents.map((agent) => (
            <li key={agent.id}>
              <Button variant="ghost" type="button" className="w-full justify-start" title={agent.name} onClick={() => onSelect(agent)} disabled={disabled}>
                <span className="truncate">{agent.name}</span>
              </Button>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-muted-foreground">{t("archive.empty")}</p>)}
    </div>
  );
}

export function AgentArchiveTranscript({ path, agentId, autoHeight }: {
  path: string;
  agentId?: string;
  autoHeight?: boolean;
}) {
  const { t } = useTranslation("workbench");
  const { connected, display } = useWorkbenchRuntime();
  const [load, setLoad] = useState<{ path: string; messages?: ChatItem[]; error?: "missing" | "failed" }>();
  useEffect(() => {
    if (!connected || !path) return;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    async function readArchive() {
      let identity: { agent_id: string; context: ContextInfo | null };
      try {
        identity = await gatewayRequest("GET", `/agents/${encodeURIComponent(path)}/context`, undefined, options);
      } catch (cause) {
        if (!(agentId && cause instanceof GatewayHttpError && cause.status === 404)) throw cause;
        identity = { agent_id: agentId, context: null };
      }
      const id = agentId || identity.agent_id;
      let session = identity.agent_id === id ? identity.context?.id : undefined;
      if (!session && agentId) {
        const records: { id: string }[] = await gatewayRequest("GET", `/storage/agents/${encodeURIComponent(id)}/sessions`, undefined, options);
        session = records[0]?.id;
      }
      if (!session) return [];
      const response = await gatewayRequest("GET", `/agents/${encodeURIComponent(id)}/sessions/${encodeURIComponent(session)}/history`, undefined, options);
      const raw: BackendMessage[] = Array.isArray(response) ? response : response.messages ?? [];
      const messages: ChatItem[] = [];
      let sliceStarted = performance.now();
      for (const message of raw) {
        controller.signal.throwIfAborted();
        messages.push(...convertMessage(message));
        if (performance.now() - sliceStarted >= 8) {
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          sliceStarted = performance.now();
        }
      }
      return messages;
    }
    void readArchive()
      .then(messages => { if (!controller.signal.aborted) setLoad({ path, messages }); })
      .catch(cause => {
        if (controller.signal.aborted) return;
        const error = cause instanceof GatewayHttpError && cause.status === 404 ? "missing" : "failed";
        setLoad({ path, error });
      });
    return () => controller.abort();
  }, [agentId, connected, path]);
  const archive = load?.path === path ? load : undefined;
  if (archive?.error) {
    return <p role="alert" className="p-4 text-sm text-muted-foreground">{t(archive.error === "missing" ? "archive.missing" : "archive.loadFailed")}</p>;
  }
  return <AgentTranscript messages={archive?.messages ?? []} historyLoading={!archive} streaming={null} display={display} autoHeight={autoHeight} />;
}
