import * as monaco from "monaco-editor";
import { toast } from "sonner";
import { gatewayRequest, newGatewayRequestId, webApiPath } from "@/gateway";
import i18n from "@/i18n";
import { completionSuggestions, type CompletionResult } from "./completion";
import { markdownText, range, type SourceRange } from "./workspace-protocol";

const LOCATION_SCHEME = "autonomics-lsp";
const MARKER_OWNER = "autonomics-lsp";

export type DiagnosticStatus = {
  state: "pending" | "ready" | "unavailable";
  source?: "saved" | "draft";
  version?: "versioned" | "unversioned";
  count?: number;
  revision?: string;
  error?: string;
};

export type WorkspaceLanguageSource = {
  workspaceId: string;
  path: string;
  savedText: string;
  saving: boolean;
  visible: boolean;
  serverRevision: number;
  preview: (path: string, signal: AbortSignal) => Promise<string | undefined>;
  open: (path: string, writable: boolean, position?: monaco.IPosition) => void;
  onDiagnostics: (status: DiagnosticStatus | null) => void;
};

type Location = SourceRange & { path: string; writable: boolean; revision: string };
type Hover = { text: string; range: SourceRange | null };
type Features = {
  definition: boolean;
  hover: boolean;
  references: boolean;
  completion: boolean;
  completion_triggers: string[];
};
type Diagnostic = {
  range: SourceRange;
  message: string;
  severity: "error" | "warning" | "information" | "hint";
  source: string | null;
  code: string | null;
  related?: Array<Location & { message: string }>;
};
type DiagnosticSnapshot = {
  state: string;
  source?: "saved" | "draft";
  capabilities: Features | null;
  revision?: string;
  version?: "pending" | "versioned" | "unversioned";
  items?: Diagnostic[];
  error?: string;
};

const severity = {
  error: monaco.MarkerSeverity.Error,
  warning: monaco.MarkerSeverity.Warning,
  information: monaco.MarkerSeverity.Info,
  hint: monaco.MarkerSeverity.Hint,
};

async function savedRevision(text: string): Promise<string | undefined> {
  const digest = await globalThis.crypto?.subtle?.digest("SHA-256", new TextEncoder().encode(text));
  return digest && Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type Drafts = Map<string, string>;
type DiagnosticWatch = {
  source: WorkspaceLanguageSource;
  drafts: Drafts;
  abort: AbortController;
  stream?: EventSource;
  timer?: ReturnType<typeof setTimeout>;
};

const editors = new Map<monaco.editor.ITextModel, {
  getSource: () => WorkspaceLanguageSource | undefined;
  refresh: () => void;
}>();
let viewId: string | undefined;

function windowDrafts(workspaceId: string): Drafts {
  const drafts: Drafts = new Map();
  for (const [model, editor] of editors) {
    const source = editor.getSource();
    if (source?.workspaceId !== workspaceId || model.isDisposed()) continue;
    const text = model.getValue(monaco.editor.EndOfLinePreference.LF);
    if (text !== source.savedText) drafts.set(source.path, text);
  }
  return drafts;
}

function sameDrafts(left: Drafts, right: Drafts) {
  return left.size === right.size && [...left].every(([path, text]) => right.get(path) === text);
}

function draftPayload(drafts: Drafts) {
  if (drafts.size === 0) return;
  viewId ??= newGatewayRequestId().replaceAll("-", "");
  return { id: viewId, documents: [...drafts].map(([path, text]) => ({ path, text })) };
}

function refreshWorkspace(workspaceId: string | undefined) {
  for (const editor of editors.values()) {
    if (editor.getSource()?.workspaceId === workspaceId) editor.refresh();
  }
}

type ProviderRegistration = monaco.IDisposable & { refresh(): void };

export function registerWorkspaceIntelligence(
  model: monaco.editor.ITextModel,
  modelPattern: string,
  getSource: () => WorkspaceLanguageSource | undefined,
): ProviderRegistration {
  const lifetime = new AbortController();
  const selector = { scheme: model.uri.scheme, pattern: modelPattern };
  const providerEntries: monaco.IDisposable[] = [];
  const peekModels = new Map<string, monaco.editor.ITextModel>();
  let knownFeatures = "";
  let lastRevision: { text: string; revision: Promise<string | undefined> } | undefined;
  let watched: DiagnosticWatch | undefined;
  const base = (source: WorkspaceLanguageSource) => `/acp/workspaces/${encodeURIComponent(source.workspaceId)}/lsp`;
  const revision = (text: string) => {
    if (lastRevision?.text !== text) lastRevision = { text, revision: savedRevision(text) };
    return lastRevision.revision;
  };
  const clearMarkers = () => {
    if (!model.isDisposed()) monaco.editor.setModelMarkers(model, MARKER_OWNER, []);
  };

  function targetUri(source: WorkspaceLanguageSource, target: Location): monaco.Uri {
    return target.path === source.path ? model.uri : monaco.Uri.from({
      scheme: LOCATION_SCHEME,
      authority: source.workspaceId,
      path: `/${target.path}`,
      query: new URLSearchParams({
        model: model.id,
        writable: String(target.writable),
        revision: target.revision,
      }).toString(),
    });
  }

  async function prepareLocations(items: Location[], source: WorkspaceLanguageSource, signal: AbortSignal, drafts: Drafts) {
    // Monaco standalone resolves peek previews from its model registry.
    // Reference lists can span many files, so load the first few previews
    // and keep the remaining locations available for direct navigation.
    const targets = new Map(items.filter((item) => item.path !== source.path)
      .map((item) => [targetUri(source, item).toString(), item]));
    for (const [key, preview] of peekModels) {
      if (!targets.has(key) && !preview.isAttachedToEditor()) {
        preview.dispose();
        peekModels.delete(key);
      }
    }
    await Promise.all([...targets.entries()].map(async ([key, item], index) => {
      if (peekModels.has(key)) return;
      let text = "";
      if (index < 12) {
        const contents = drafts.get(item.path) ?? await source.preview(item.path, signal).catch(() => undefined);
        if (contents !== undefined) {
          const revision = await savedRevision(contents);
          if (!revision || revision === item.revision) text = contents;
        }
      }
      if (signal.aborted || peekModels.has(key)) return;
      peekModels.set(key, monaco.editor.createModel(text, model.getLanguageId(), targetUri(source, item)));
    }));
  }

  async function lookup<T>(
    current: monaco.editor.ITextModel,
    position: monaco.IPosition,
    token: monaco.CancellationToken,
    action: "definition" | "references" | "hover" | "completion",
    options: {
      includeDeclaration?: boolean;
      trigger?: string;
      prepare?: (value: T, source: WorkspaceLanguageSource, signal: AbortSignal, drafts: Drafts) => Promise<void>;
    } = {},
  ): Promise<{ value: T; source: WorkspaceLanguageSource } | undefined> {
    const source = getSource();
    if (!source || current !== model || source.saving || token.isCancellationRequested || lifetime.signal.aborted) return;
    const drafts = windowDrafts(source.workspaceId);
    const explicit = action === "definition" || action === "references";
    const version = model.getVersionId();
    const request = new AbortController();
    const signal = AbortSignal.any([request.signal, lifetime.signal]);
    const cancellation = token.onCancellationRequested(() => request.abort());
    const change = model.onDidChangeContent(() => request.abort());
    const isCurrent = () => {
      const latest = getSource();
      return !signal.aborted && !model.isDisposed() && model.getVersionId() === version &&
        latest?.workspaceId === source.workspaceId && latest.path === source.path &&
        latest.savedText === source.savedText && latest.serverRevision === source.serverRevision && !latest.saving &&
        sameDrafts(drafts, windowDrafts(source.workspaceId));
    };
    try {
      const expectedRevision = await revision(drafts.get(source.path) ?? source.savedText);
      if (!isCurrent()) return;
      const value: T = await gatewayRequest("POST", `${base(source)}/query`, {
        action,
        path: source.path,
        line: position.lineNumber,
        column: position.column,
        expected_revision: expectedRevision,
        include_declaration: options.includeDeclaration,
        trigger_character: options.trigger,
        draft: draftPayload(drafts),
      }, { signal });
      if (isCurrent()) await options.prepare?.(value, source, signal, drafts);
      return isCurrent() ? { value, source } : undefined;
    } catch (error) {
      if (explicit && isCurrent()) toast.error(error instanceof Error ? error.message : String(error));
      return;
    } finally {
      cancellation.dispose();
      change.dispose();
    }
  }

  function setFeatures(features: Features | null) {
    const key = JSON.stringify(features);
    if (knownFeatures === key) return;
    knownFeatures = key;
    providerEntries.splice(0).forEach((provider) => provider.dispose());
    if (features?.definition !== false) providerEntries.push(monaco.languages.registerDefinitionProvider(selector, {
      async provideDefinition(current, position, token) {
        const result = await lookup<{ items: Location[] }>(current, position, token, "definition", {
          prepare: (value, source, signal, drafts) => prepareLocations(value.items, source, signal, drafts),
        });
        return result?.value.items.map((item) => ({ uri: targetUri(result.source, item), range: range(item) }));
      },
    }));
    if (features?.references) providerEntries.push(monaco.languages.registerReferenceProvider(selector, {
      async provideReferences(current, position, context, token) {
        const result = await lookup<{ items: Location[] }>(current, position, token, "references", {
          includeDeclaration: context.includeDeclaration,
          prepare: (value, source, signal, drafts) => prepareLocations(value.items, source, signal, drafts),
        });
        return result?.value.items.map((item) => ({ uri: targetUri(result.source, item), range: range(item) }));
      },
    }));
    if (features?.hover) providerEntries.push(monaco.languages.registerHoverProvider(selector, {
      async provideHover(current, position, token) {
        const result = await lookup<Hover>(current, position, token, "hover");
        if (result?.value.text) return {
          contents: [markdownText(result.value.text)],
          range: result.value.range ? range(result.value.range) : undefined,
        };
      },
    }));
    if (features?.completion) providerEntries.push(monaco.languages.registerCompletionItemProvider(selector, {
      triggerCharacters: features.completion_triggers,
      async provideCompletionItems(current, position, context, token) {
        const result = await lookup<CompletionResult>(current, position, token, "completion", {
          trigger: context.triggerCharacter,
        });
        if (result) return completionSuggestions(model, position, result.value);
      },
    }));
  }

  function showDiagnostics(source: WorkspaceLanguageSource, snapshot: DiagnosticSnapshot) {
    if (snapshot.capabilities) setFeatures(snapshot.capabilities);
    if (snapshot.state !== "ready" || !snapshot.version || snapshot.version === "pending") {
      clearMarkers();
      source.onDiagnostics(snapshot.state === "pending" || snapshot.state === "indexing"
        ? { state: "pending", revision: snapshot.revision, source: snapshot.source }
        : { state: "unavailable", error: snapshot.error });
      return;
    }

    const items = snapshot.items ?? [];
    const unversioned = snapshot.version === "unversioned";
    monaco.editor.setModelMarkers(model, MARKER_OWNER, items.map((item) => ({
      ...range(item.range),
      message: item.message,
      severity: severity[item.severity],
      source: unversioned
        ? `${item.source ?? "LSP"} · ${i18n.t("acp:workspace.lspUnversioned")}`
        : item.source ?? undefined,
      code: item.code ?? undefined,
      relatedInformation: item.related?.map((related) => ({
        ...range(related),
        message: related.message,
        resource: targetUri(source, related),
      })),
    })));
    source.onDiagnostics({
      state: "ready", source: snapshot.source, count: items.length, version: snapshot.version, revision: snapshot.revision,
    });
  }

  function stopWatch() {
    watched?.stream?.close();
    watched?.abort.abort();
    clearTimeout(watched?.timer);
    watched = undefined;
  }

  function refresh() {
    const source = getSource();
    const active = Boolean(source?.visible && !source.saving);
    const current = watched?.source;
    const drafts = source ? windowDrafts(source.workspaceId) : new Map<string, string>();
    if (source && current && active && watched && current.workspaceId === source.workspaceId &&
        current.path === source.path && current.savedText === source.savedText &&
        current.serverRevision === source.serverRevision &&
        sameDrafts(drafts, watched.drafts)) return;
    stopWatch();
    clearMarkers();
    if (!source || !active || lifetime.signal.aborted) {
      source?.onDiagnostics(null);
      return;
    }
    const watch: DiagnosticWatch = { source, drafts, abort: new AbortController() };
    watched = watch;
    source.onDiagnostics({ state: "pending", source: drafts.size ? "draft" : "saved" });
    if (drafts.size) {
      watch.timer = setTimeout(() => void pollDiagnostics(watch), 250);
      return;
    }
    void revision(source.savedText).then((expectedRevision) => {
      if (watched !== watch) return;
      const params = new URLSearchParams({ path: source.path });
      if (expectedRevision) params.set("expected_revision", expectedRevision);
      const stream = new EventSource(webApiPath(`${base(source)}/diagnostic-events?${params}`));
      watch.stream = stream;
      stream.addEventListener("snapshot", (event: MessageEvent<string>) => {
        const latest = getSource();
        if (watched !== watch || model.isDisposed() || !latest?.visible || latest.saving ||
            latest.workspaceId !== source.workspaceId || latest.path !== source.path ||
            latest.savedText !== source.savedText || latest.serverRevision !== source.serverRevision ||
            model.getValue(monaco.editor.EndOfLinePreference.LF) !== source.savedText) return;
        const snapshot: DiagnosticSnapshot = JSON.parse(event.data);
        if (expectedRevision && snapshot.revision && snapshot.revision !== expectedRevision) return;
        if (snapshot.state === "stale_revision") stream.close();
        showDiagnostics(latest, snapshot);
      });
      stream.onerror = () => {
        if (watched !== watch) return;
        clearMarkers();
        (getSource() ?? source).onDiagnostics({ state: "unavailable" });
      };
    }).catch(() => {
      if (watched === watch) source.onDiagnostics({ state: "unavailable" });
    });
  }

  async function pollDiagnostics(watch: DiagnosticWatch) {
    const { source, drafts, abort } = watch;
    const isCurrent = () => watched === watch && !model.isDisposed() &&
      sameDrafts(drafts, windowDrafts(source.workspaceId));
    let delay = 1500;
    try {
      const expectedRevision = await revision(drafts.get(source.path) ?? source.savedText);
      if (!isCurrent()) return;
      const snapshot: DiagnosticSnapshot = await gatewayRequest("POST", `${base(source)}/query`, {
        action: "diagnostics", path: source.path,
        expected_revision: expectedRevision, draft: draftPayload(drafts),
      }, { signal: abort.signal });
      if (!isCurrent()) return;
      if (!expectedRevision || snapshot.revision === expectedRevision) showDiagnostics(source, snapshot);
      if (snapshot.state === "pending") delay = 500;
    } catch (error) {
      if (!isCurrent()) return;
      clearMarkers();
      source.onDiagnostics({ state: "unavailable", source: "draft",
        error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (isCurrent()) watch.timer = setTimeout(() => void pollDiagnostics(watch), delay);
    }
  }

  setFeatures(null);
  editors.set(model, { getSource, refresh });
  let previousWorkspace: string | undefined;
  const refreshWindow = () => {
    const workspace = getSource()?.workspaceId;
    if (previousWorkspace !== workspace) refreshWorkspace(previousWorkspace);
    previousWorkspace = workspace;
    refreshWorkspace(workspace);
  };
  const change = model.onDidChangeContent(refreshWindow);
  const opener = monaco.editor.registerEditorOpener({
    openCodeEditor(editor, uri, location) {
      const source = getSource();
      if (!source || editor.getModel() !== model || uri.scheme !== LOCATION_SCHEME ||
          uri.authority !== source.workspaceId) return false;
      const params = new URLSearchParams(uri.query);
      if (params.get("model") !== model.id) return false;
      const position = location && ("startLineNumber" in location
        ? { lineNumber: location.startLineNumber, column: location.startColumn }
        : location);
      source.open(uri.path.slice(1), params.get("writable") === "true", position);
      return true;
    },
  });
  return {
    refresh: refreshWindow,
    dispose() {
      lifetime.abort();
      stopWatch();
      editors.delete(model);
      refreshWorkspace(previousWorkspace);
      clearMarkers();
      getSource()?.onDiagnostics(null);
      opener.dispose();
      change.dispose();
      providerEntries.forEach((provider) => provider.dispose());
      peekModels.forEach((preview) => preview.dispose());
    },
  };
}
