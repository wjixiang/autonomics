// Keep open bibliography panes in sync with writes from other workbench tabs.
type Listener = (articleId: string, attachedPdf: boolean) => void;
const listeners = new Set<Listener>();

export function watchLibraryChanges(listener: Listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyLibraryChange(articleId: string, attachedPdf: boolean) {
  for (const listener of listeners) listener(articleId, attachedPdf);
}
