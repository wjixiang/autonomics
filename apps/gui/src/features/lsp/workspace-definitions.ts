import * as monaco from "monaco-editor";
import { toast } from "sonner";
import { gatewayRequest } from "@/gateway";
import i18n from "@/i18n";

const DEFINITION_SCHEME = "autonomics-definition";

export type WorkspaceDefinitionSource = {
  workspaceId: string;
  path: string;
  isSaved: (text: string) => boolean;
  open: (path: string, writable: boolean, position?: monaco.IPosition) => void;
};

type Definition = {
  path: string;
  line: number;
  column: number;
  end_line: number;
  end_column: number;
  writable: boolean;
};

async function savedRevision(text: string): Promise<string | undefined> {
  // Web Crypto is available on desktop and secure browser origins.
  const digest = await globalThis.crypto?.subtle?.digest("SHA-256", new TextEncoder().encode(text));
  return digest && Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function registerWorkspaceDefinitions(
  model: monaco.editor.ITextModel,
  modelPattern: string,
  getSource: () => WorkspaceDefinitionSource | undefined,
): monaco.IDisposable {
  const lifetime = new AbortController();
  const provider = monaco.languages.registerDefinitionProvider(
    { scheme: model.uri.scheme, pattern: modelPattern },
    {
      async provideDefinition(current, position, token) {
        const source = getSource();
        if (!source || current !== model || token.isCancellationRequested || lifetime.signal.aborted) return;
        const text = model.getValue(monaco.editor.EndOfLinePreference.LF);
        if (!source.isSaved(text)) {
          toast.info(i18n.t("acp:workspace.lspSaveBeforeDefinition"));
          return;
        }
        const version = model.getVersionId();
        const request = new AbortController();
        const signal = AbortSignal.any([request.signal, lifetime.signal]);
        const cancellation = token.onCancellationRequested(() => request.abort());
        const change = model.onDidChangeContent(() => request.abort());
        const isCurrent = () => !signal.aborted && !model.isDisposed() &&
          model.getVersionId() === version && getSource()?.workspaceId === source.workspaceId;
        try {
          const revision = await savedRevision(text);
          if (!isCurrent()) return;
          const result: { items: Definition[] } = await gatewayRequest(
            "POST",
            `/acp/workspaces/${encodeURIComponent(source.workspaceId)}/lsp/definition`,
            { path: source.path, line: position.lineNumber, column: position.column, expected_revision: revision },
            { signal },
          );
          if (!isCurrent()) return;
          return result.items.map((target) => ({
            uri: target.path === source.path ? model.uri : monaco.Uri.from({
              scheme: DEFINITION_SCHEME,
              authority: source.workspaceId,
              path: `/${target.path}`,
              query: target.writable ? "writable" : "",
            }),
            range: new monaco.Range(target.line, target.column, target.end_line, target.end_column),
          }));
        } catch (error) {
          if (isCurrent()) toast.error(error instanceof Error ? error.message : String(error));
          return;
        } finally {
          cancellation.dispose();
          change.dispose();
        }
      },
    },
  );
  const opener = monaco.editor.registerEditorOpener({
    openCodeEditor(editor, uri, location) {
      const source = getSource();
      if (!source || editor.getModel() !== model || uri.scheme !== DEFINITION_SCHEME ||
          uri.authority !== source.workspaceId) return false;
      const position = location && ("startLineNumber" in location
        ? { lineNumber: location.startLineNumber, column: location.startColumn }
        : location);
      source.open(uri.path.slice(1), uri.query === "writable", position);
      return true;
    },
  });
  return {
    dispose() {
      lifetime.abort();
      opener.dispose();
      provider.dispose();
    },
  };
}
