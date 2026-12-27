import { clearSelectionCapture, publishSelectionCapture, selectionResource, sourceRange, type SelectionSourceInfo, type SourceRange } from "@/features/context";
import { registerWorkspaceIntelligence, type WorkspaceLanguageSource } from "@/features/lsp";
import { useEffect, useLayoutEffect, useMemo, useRef, type MutableRefObject } from "react";
import * as monaco from "monaco-editor";
import { useTheme } from "@/hooks/use-theme";
import { isEditingElsewhere } from "@/lib/utils";
import "./monaco-workers";
import { MONACO_SYSTEM_THEME, useMonacoSystemTheme, watchMonacoSystemTheme } from "./monaco-theme";
import { getMonacoPreferences, MONACO_DEFAULT_OPTIONS, subscribeMonacoPreferences } from "./monaco-preferences";

let nextModelId = 0;

export function monacoLanguageForPath(path: string): string {
  const name = (path.split("/").pop() ?? path).toLowerCase();
  const languages = monaco.languages.getLanguages();
  const byName = languages.find((language) =>
    language.filenames?.some((filename) => filename.toLowerCase() === name),
  );
  if (byName) return byName.id;
  if (name === ".zshrc" || name.endsWith(".zsh")) return "shell";

  // Prefer compound extensions such as .d.ts over shorter ones.
  const extensions = languages.flatMap(({ id, extensions }) =>
    (extensions ?? []).map((extension) => ({ id, extension: extension.toLowerCase() })),
  ).sort((a, b) => b.extension.length - a.extension.length);
  return extensions.find(({ extension }) => name.endsWith(extension))?.id ?? "plaintext";
}

export function MonacoTextEditor({ path, initialText, position, appliedPositionRef, viewStateRef, autoFocus = true, ariaLabel, readOnly, onChange, onSave, onSelectionChange, selectionSource, languageService }: {
  path: string;
  initialText: string;
  position?: monaco.IPosition;
  appliedPositionRef?: MutableRefObject<monaco.IPosition | undefined>;
  viewStateRef?: MutableRefObject<monaco.editor.ICodeEditorViewState | null>;
  autoFocus?: boolean;
  ariaLabel: string;
  readOnly: boolean;
  onChange: (text: string) => void;
  onSave: () => void;
  onSelectionChange: (text: string, lines?: string, ranges?: readonly SourceRange[]) => void;
  selectionSource?: () => SelectionSourceInfo;
  languageService?: WorkspaceLanguageSource;
}) {
  const host = useRef<HTMLDivElement>(null);
  const autoFocusRef = useRef(autoFocus);
  autoFocusRef.current = autoFocus;
  const callbacks = useRef({ onChange, onSave, onSelectionChange, ariaLabel, readOnly, selectionSource });
  callbacks.current = { onChange, onSave, onSelectionChange, ariaLabel, readOnly, selectionSource };
  const { resolved } = useTheme();
  const language = useMemo(() => monacoLanguageForPath(path), [path]);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const languageSource = useRef(languageService);
  languageSource.current = languageService;
  const intelligence = useRef<ReturnType<typeof registerWorkspaceIntelligence> | null>(null);
  const sourceText = useRef(initialText);
  sourceText.current = initialText;
  const replacingText = useRef(false);

  useMonacoSystemTheme(resolved === "dark");
  useEffect(() => watchMonacoSystemTheme(), []);
  useLayoutEffect(() => () => {
    if (viewStateRef && editorRef.current && host.current?.isConnected) {
      viewStateRef.current = editorRef.current.saveViewState();
    }
  }, [viewStateRef]);
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const uri = monaco.Uri.from({ scheme: "inmemory", path: `/workspace-file/${++nextModelId}/${path}` });
    let model: monaco.editor.ITextModel | undefined;
    let change: monaco.IDisposable | undefined;

    const configure = () => {
      const previous = editorRef.current;
      const state = previous?.saveViewState() ?? viewStateRef?.current ?? null;
      const focus = previous
        ? previous.hasTextFocus()
        : !viewStateRef?.current &&
          autoFocusRef.current &&
          !element.closest("[inert], [hidden]") &&
          !isEditingElsewhere(element);
      previous?.dispose();

      const options = structuredClone(getMonacoPreferences());
      const mode = options.language ?? language;
      const editor = monaco.editor.create(element, {
        ...MONACO_DEFAULT_OPTIONS,
        ...options,
        minimap: { ...MONACO_DEFAULT_OPTIONS.minimap, ...options.minimap },
        padding: { ...MONACO_DEFAULT_OPTIONS.padding, ...options.padding },
        theme: options.theme ?? MONACO_SYSTEM_THEME,
        model: null,
        ariaLabel: callbacks.current.ariaLabel,
        readOnly: callbacks.current.readOnly,
        domReadOnly: callbacks.current.readOnly,
      });
      editorRef.current = editor;
      if (model) {
        if (model.getLanguageId() !== mode) monaco.editor.setModelLanguage(model, mode);
      } else {
        model = monaco.editor.createModel(sourceText.current, mode, uri);
        change = model.onDidChangeContent(() => {
          if (model && !replacingText.current) callbacks.current.onChange(model.getValue(monaco.editor.EndOfLinePreference.LF));
        });
      }
      editor.setModel(model);
      if (state) editor.restoreViewState(state);
      const selectionModel = model;
      editor.onDidScrollChange((event) => {
        if (replacingText.current || !viewStateRef) return;
        if (event.scrollWidthChanged && event.scrollLeft === 0 && (viewStateRef.current?.viewState?.scrollLeft ?? 0) > 0) {
          return;
        }
        viewStateRef.current = editor.saveViewState();
      });
      editor.onDidChangeCursorSelection(({ selection, secondarySelections }) => {
        if (!replacingText.current && viewStateRef) {
          viewStateRef.current = editor.saveViewState();
        }
        const ranges = [selection, ...secondarySelections].filter(range => !range.isEmpty());
        const text = ranges.map(range => selectionModel.getValueInRange(range, monaco.editor.EndOfLinePreference.LF)).join("\n");
        const lines = ranges.map(range => `L${range.startLineNumber}-L${range.endLineNumber}`).join(", ");
        callbacks.current.onSelectionChange(text, lines || undefined, ranges);
        if (callbacks.current.selectionSource && editor.hasTextFocus()) {
          const captureText = ranges.map(range => selectionModel.getValueInRange(range)).join("\n\n");
          if (!captureText.trim()) {
            clearSelectionCapture(element);
          } else {
            const source = callbacks.current.selectionSource();
            const version = selectionModel.getVersionId();
            publishSelectionCapture({
              owner: element,
              resource: selectionResource({
                ...source, location: { ...source.location, ranges: ranges.map(sourceRange) },
              }, captureText),
              containsPoint: (x, y) => {
                const currentEditor = editorRef.current;
                if (!currentEditor || currentEditor.getModel() !== selectionModel || selectionModel.getVersionId() !== version) return false;
                const target = currentEditor.getTargetAtClientPoint(x, y);
                const currentRanges = currentEditor.getSelections()?.filter(sel => !sel.isEmpty());
                return target?.type === monaco.editor.MouseTargetType.CONTENT_TEXT &&
                  currentRanges?.length === ranges.length &&
                  ranges.every(range => currentRanges.some(current => current.equalsRange(range))) &&
                  ranges.some(range => range.containsPosition(target.position));
              },
            });
          }
        }
      });
      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => callbacks.current.onSave());
      if (focus) editor.focus();
    };
    configure();
    const stop = subscribeMonacoPreferences(configure);
    return () => {
      stop();
      if (viewStateRef && editorRef.current && element.isConnected) {
        viewStateRef.current = editorRef.current.saveViewState();
      }
      change?.dispose();
      editorRef.current?.dispose();
      editorRef.current = null;
      model?.dispose();
      callbacks.current.onSelectionChange("");
      clearSelectionCapture(element);
    };
  }, [language, path, viewStateRef]);
  const hasLanguageService = Boolean(languageService);
  useEffect(() => {
    const model = editorRef.current?.getModel();
    if (!hasLanguageService || !model) return;
    const folder = model.uri.path.split("/").slice(0, 3).join("/");
    const registration = registerWorkspaceIntelligence(model, `${folder}/**`, () => languageSource.current);
    intelligence.current = registration;
    registration.refresh();
    return () => {
      intelligence.current = null;
      registration.dispose();
    };
  }, [hasLanguageService, language, path, viewStateRef]);
  useEffect(() => editorRef.current?.updateOptions({ ariaLabel, readOnly, domReadOnly: readOnly }), [ariaLabel, language, path, readOnly]);

  useEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model || model.getValue(monaco.editor.EndOfLinePreference.LF) === initialText) return;
    const viewState = editor.saveViewState() ?? viewStateRef?.current ?? null;
    replacingText.current = true;
    try {
      model.setValue(initialText);
      if (viewState) editor.restoreViewState(viewState);
    } finally {
      replacingText.current = false;
    }
    if (viewStateRef) {
      const next = editor.saveViewState();
      if (next && viewState?.viewState?.scrollLeft && next.viewState.scrollLeft === 0) {
        next.viewState.scrollLeft = viewState.viewState.scrollLeft;
      }
      viewStateRef.current = next;
    }
  }, [initialText, viewStateRef]);

  useEffect(() => intelligence.current?.refresh(), [
    languageService?.workspaceId, languageService?.path, languageService?.savedText,
    languageService?.saving, languageService?.visible, languageService?.serverRevision,
  ]);

  useEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!position || !editor || !model) return;
    if (appliedPositionRef && appliedPositionRef.current === position) return;
    if (appliedPositionRef) appliedPositionRef.current = position;
    const target = model.validatePosition(position);
    editor.setPosition(target);
    editor.revealPositionInCenter(target);
    if (viewStateRef) viewStateRef.current = editor.saveViewState();
  }, [language, path, position, appliedPositionRef, viewStateRef]);

  return <div ref={host} className="min-h-0 flex-1" data-editor-model-selection="" data-testid="monaco-text-editor" />;
}
