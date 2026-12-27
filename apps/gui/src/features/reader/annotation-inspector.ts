import type { ReadingTextRange } from './reading-text-range';
import { i18next } from './i18n';
import { escapeHtml } from '@/lib/markdown';
import { defaultAnnotationColor, annotationPalette } from '@/lib/annotation-colors';
import { AnnotationHoverCard } from './annotation-hover-card';

export type ReaderAnnotation = {
  id: string; content: string; kind?: "highlight" | "comment" | "underline" | "area"; page?: number; color?: string;
  comment?: string; tags?: string[];
  rects?: Array<{ left: number; top: number; width: number; height: number; space?: string; text_range?: ReadingTextRange }>;
};
export type AnnotationPatch = { comment?: string; tags?: string[]; color?: string };

/** Zotero's selected-annotation/PopupPreview interaction, adapted to our API.
 * Hit-test painted rectangles without placing click targets over selectable
 * text: dragging across an existing highlight must still select native text. */
export class AnnotationInspector {
  private annotations = new Map<string, ReaderAnnotation>();
  private selected: string | null = null;
  private contextTarget: string | null = null;
  private popup = document.createElement('div');
  private contextMenu = document.createElement('div');
  private outline = document.createElement('div');
  private hoverCard: AnnotationHoverCard;
  private commitTagInput: (() => void) | null = null;
  private events = new AbortController();
  private mutations: MutationObserver;
  private resize: ResizeObserver;
  private frame = 0;
  private timer: number | null = null;
  private pending = new Map<string, AnnotationPatch>();
  private drafts = new Map<string, AnnotationPatch>();
  private failed = new Set<string>();
  private queue: Promise<void> = Promise.resolve();
  private down: { x: number; y: number; id: string | null } | null = null;
  private disposed = false;

  constructor(
    private root: HTMLElement,
    private update: (id: string, patch: AnnotationPatch) => Promise<ReaderAnnotation>,
    private remove: (id: string) => Promise<void>,
    private clearTextSelection: () => void,
    private onReference?: (annotation: ReaderAnnotation) => void,
  ) {
    this.popup.className = 'reader-annotation-editor';
    this.contextMenu.className = 'reader-annotation-context-menu';
    this.contextMenu.setAttribute('role', 'menu');
    this.contextMenu.setAttribute('data-context-menu', 'custom');
    this.contextMenu.hidden = true;
    this.outline.className = 'reader-annotation-outline'; this.outline.hidden = true;
    root.append(this.outline, this.contextMenu);
    this.hoverCard = new AnnotationHoverCard(root, this.popup, () => this.close());
    const { signal } = this.events;
    document.addEventListener('pointerdown', event => {
      if (this.contextTarget && !(event.target instanceof Element && event.target.closest('.reader-annotation-context-menu'))) {
        this.closeContextMenu();
      }
    }, { signal, capture: true });
    root.addEventListener('contextmenu', event => {
      const target = event.target;
      if (!(target instanceof Element) || target.closest('.reader-annotation-popup,.reader-annotation-context-menu')) return;
      const directId = target.closest<HTMLElement>('.reader-annotation-list-item,.reader-highlight-note-indicator')?.dataset.annotationId ?? null;
      let id = directId;
      if (!id && target.closest('.reader-page-area,.reader-reflow')) {
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed && selection.toString().trim()) return;
        id = this.annotationIdAt(event.clientX, event.clientY);
      }
      if (!id || !this.annotations.has(id)) return;
      event.preventDefault();
      event.stopPropagation();
      this.openContextMenu(id, event.clientX, event.clientY);
    }, { signal });
    root.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !event.isPrimary || (event.target as Element).closest('.reader-annotation-popup,.reader-annotation-context-menu')) return;
      if (['area','underline','highlight','note'].includes(root.dataset.annotationTool ?? '')) { this.down = null; this.close(); return; }
      if (!(event.target as Element).closest('.reader-page-area,.reader-reflow')) { this.close(); return; }
      if (root.dataset.annotationTool && root.dataset.annotationTool !== 'pointer') {
        this.down = null; this.close(); return;
      }
      this.down = { x: event.clientX, y: event.clientY, id: this.annotationIdAt(event.clientX, event.clientY) };
      this.close();
    }, { signal, capture: true });
    root.addEventListener('pointerup', event => {
      const down = this.down; this.down = null;
      if (!down?.id || event.button !== 0 || Math.hypot(event.clientX - down.x, event.clientY - down.y) > 4) return;
      if (!window.getSelection()?.isCollapsed || this.annotationIdAt(event.clientX, event.clientY) !== down.id) return;
      this.select(down.id, { x: event.clientX, y: event.clientY });
    }, { signal });
    root.addEventListener('pointercancel', () => { this.down = null; }, { signal });
    document.addEventListener('pointerup', () => { this.down = null; }, { signal });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && this.contextTarget) {
        event.preventDefault(); event.stopPropagation(); this.closeContextMenu();
        return;
      }
      if (event.key === 'Escape' && this.selected) {
        event.preventDefault(); event.stopPropagation(); this.close();
      }
    }, { signal, capture: true });
    root.addEventListener('scroll', () => { this.closeContextMenu(); this.scheduleLayout(); }, { signal, capture: true });
    window.addEventListener('resize', () => { this.closeContextMenu(); this.scheduleLayout(); }, { signal });
    window.addEventListener('blur', () => this.closeContextMenu(), { signal });
    this.mutations = new MutationObserver(() => this.scheduleLayout());
    this.mutations.observe(root, { childList: true, subtree: true });
    this.resize = new ResizeObserver(() => this.scheduleLayout());
    this.resize.observe(root);
  }

  setAnnotations(annotations: ReaderAnnotation[]) {
    this.annotations = new Map(annotations.filter(a => !a.kind || ["comment","highlight","underline","area"].includes(a.kind)).map(annotation => [annotation.id, annotation]));
    if (this.selected && !this.annotations.has(this.selected)) this.close();
    if (this.contextTarget && !this.annotations.has(this.contextTarget)) this.closeContextMenu();
    this.scheduleLayout();
  }

  private marks(id?: string): HTMLElement[] {
    return [...this.root.querySelectorAll<HTMLElement>('.reader-annotation,.reader-reflow-highlight')]
      .filter(mark => (!id || mark.dataset.annotationId === id) && mark.getBoundingClientRect().width > 0);
  }

  annotationIdAt(x: number, y: number): string | null {
    const candidates = this.marks().filter(mark => {
      const rect = mark.getBoundingClientRect();
      const area = mark.closest('.reader-page-area,.reader-reflow')?.getBoundingClientRect();
      return area && x >= area.left && x <= area.right && y >= area.top && y <= area.bottom
        && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    });
    // Prefer the most specific highlight when annotations overlap.
    candidates.sort((a, b) => a.offsetWidth * a.offsetHeight - b.offsetWidth * b.offsetHeight);
    return candidates[0]?.dataset.annotationId ?? null;
  }

  select(id: string, _point?: { x: number; y: number }) {
    const annotation = this.annotations.get(id);
    if (!annotation) return;
    this.closeContextMenu();
    this.commitTagInput?.();
    if (this.selected !== id) this.flush();
    this.selected = id;
    this.clearTextSelection();
    this.render(annotation);
    this.scheduleLayout();
  }

  private openContextMenu(id: string, clientX: number, clientY: number) {
    const annotation = this.annotations.get(id);
    if (!annotation) return;
    this.close();
    this.contextTarget = id;
    const hasContent = annotation.content.trim().length > 0;
    this.contextMenu.setAttribute('aria-label', i18next.t('reader:inspector.contextMenuAria'));
    this.contextMenu.dataset.annotationId = id;
    this.contextMenu.innerHTML = `
      <button type="button" role="menuitem" data-annotation-context-action="edit">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>
        <span>${escapeHtml(i18next.t('reader:inspector.editAnnotation'))}</span>
      </button>
      ${hasContent ? `
      <button type="button" role="menuitem" data-annotation-context-action="copy">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
        <span>${escapeHtml(i18next.t('reader:inspector.copyHighlighted'))}</span>
      </button>` : ''}
      ${this.onReference && hasContent ? `
      <button type="button" role="menuitem" data-annotation-context-action="reference">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>
        <span>${escapeHtml(i18next.t('reader:inspector.sendToAgent'))}</span>
      </button>` : ''}
      <div role="separator" class="reader-annotation-context-separator"></div>
      <button type="button" role="menuitem" class="destructive" data-annotation-context-action="delete">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>
        <span>${escapeHtml(i18next.t('reader:inspector.deleteAnnotation'))}</span>
      </button>`;

    const items = [...this.contextMenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    this.contextMenu.onkeydown = event => {
      if (!items.length) return;
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        items[(index + 1 + items.length) % items.length]?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        items[(index - 1 + items.length) % items.length]?.focus();
      }
    };
    this.contextMenu.querySelector('[data-annotation-context-action="edit"]')?.addEventListener('click', () => {
      this.closeContextMenu();
      this.select(id);
    });
    this.contextMenu.querySelector('[data-annotation-context-action="copy"]')?.addEventListener('click', () => {
      this.closeContextMenu();
      void navigator.clipboard.writeText(annotation.content).catch(() => {});
    });
    this.contextMenu.querySelector('[data-annotation-context-action="reference"]')?.addEventListener('click', () => {
      this.closeContextMenu();
      this.onReference?.({ ...annotation, comment: this.drafts.get(annotation.id)?.comment ?? annotation.comment });
    });
    this.contextMenu.querySelector('[data-annotation-context-action="delete"]')?.addEventListener('click', () => {
      this.closeContextMenu();
      this.flush();
      void this.queue.then(() => this.remove(id)).catch(() => {});
    });

    this.contextMenu.hidden = false;
    this.contextMenu.style.left = `${clientX}px`;
    this.contextMenu.style.top = `${clientY}px`;
    const rect = this.contextMenu.getBoundingClientRect();
    const clampedLeft = Math.max(8, Math.min(clientX, window.innerWidth - rect.width - 8));
    const clampedTop = Math.max(8, Math.min(clientY, window.innerHeight - rect.height - 8));
    this.contextMenu.style.left = `${clampedLeft}px`;
    this.contextMenu.style.top = `${clampedTop}px`;
    this.scheduleLayout();
    items[0]?.focus({ preventScroll: true });
  }

  private closeContextMenu() {
    if (!this.contextTarget && this.contextMenu.hidden) return;
    this.contextTarget = null;
    this.contextMenu.hidden = true;
    this.contextMenu.replaceChildren();
    delete this.contextMenu.dataset.annotationId;
    this.scheduleLayout();
  }

  private render(annotation: ReaderAnnotation) {
    const draft = this.drafts.get(annotation.id) ?? {};
    const comment = draft.comment ?? annotation.comment ?? '';
    const tags = draft.tags ?? annotation.tags ?? [];
    this.popup.dataset.annotationId = annotation.id;
    this.popup.innerHTML = `
      <header><span class="reader-annotation-icon" aria-hidden="true">A</span><span>${escapeHtml(i18next.t('reader:inspector.page', { page: Number(annotation.page ?? 1) }))}</span><button type="button" class="reader-annotation-more" aria-label="${i18next.t('reader:inspector.options')}" aria-expanded="false">•••</button></header>
      ${annotation.kind === 'comment' ? `<p class="reader-note-content">${escapeHtml(annotation.content)}</p>` : ''}
      <textarea aria-label="${i18next.t('reader:inspector.commentAria')}" placeholder="${i18next.t('reader:inspector.commentPlaceholder')}" rows="3">${escapeHtml(comment)}</textarea>
      <div class="reader-annotation-tags"></div>
      <input class="reader-annotation-tag-input" aria-label="${i18next.t('reader:inspector.tagsAria')}" placeholder="${i18next.t('reader:inspector.tagsPlaceholder')}" />
      ${this.onReference && annotation.content.trim() ? `<button type="button" class="reader-annotation-reference" data-annotation-action="reference">${escapeHtml(i18next.t('reader:inspector.sendToAgent'))}</button>` : ''}
      <div class="reader-annotation-options" hidden>
        <div class="reader-annotation-colors" role="group" aria-label="${i18next.t('reader:inspector.highlightColor')}">${annotationPalette().map(color => `<button type="button" data-annotation-color="${color}" aria-label="${escapeHtml(i18next.t('reader:inspector.colorName', { color }))}" style="--annotation-color:${color}"></button>`).join('')}</div>
        <button type="button" data-annotation-action="copy">${escapeHtml(i18next.t('reader:inspector.copyHighlighted'))}</button>
        <button type="button" data-annotation-action="delete">${escapeHtml(i18next.t('reader:inspector.deleteAnnotation'))}</button>
      </div>
      <div class="reader-annotation-save-status" role="status"></div>`;
    this.popup.querySelector<HTMLElement>('.reader-annotation-icon')!.style.color = annotation.color ?? defaultAnnotationColor();
    this.renderTags(tags);
    if (this.failed.has(annotation.id)) this.status(i18next.t('reader:inspector.couldNotSave'), true);
    const textarea = this.popup.querySelector('textarea')!;
    textarea.addEventListener('input', () => this.stage({ comment: textarea.value }));
    textarea.addEventListener('blur', () => this.flush());
    textarea.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { this.flush(); textarea.blur(); }
    });
    const tagInput = this.popup.querySelector<HTMLInputElement>('input')!;
    const commitTags = () => {
      const entered = tagInput.value.split(/[,，]/).map(tag => tag.trim()).filter(Boolean);
      if (!entered.length) return;
      const existing = this.drafts.get(annotation.id)?.tags ?? this.annotations.get(annotation.id)?.tags ?? [];
      const tags = [...new Set([...existing, ...entered])];
      tagInput.value = ''; this.stage({ tags }); this.renderTags(tags); this.flush();
    };
    this.commitTagInput = commitTags;
    tagInput.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ',') { event.preventDefault(); commitTags(); }
    });
    tagInput.addEventListener('blur', commitTags);
    this.popup.querySelector('.reader-annotation-more')!.addEventListener('click', event => {
      const button = event.currentTarget as HTMLButtonElement;
      const options = this.popup.querySelector<HTMLElement>('.reader-annotation-options')!;
      options.hidden = !options.hidden; button.setAttribute('aria-expanded', String(!options.hidden)); this.scheduleLayout();
    });
    this.popup.querySelectorAll<HTMLButtonElement>('[data-annotation-color]').forEach(button => {
      button.addEventListener('click', () => {
        this.stage({ color: button.dataset.annotationColor! }); this.flush();
        this.popup.querySelector<HTMLElement>('.reader-annotation-icon')!.style.color = button.dataset.annotationColor!;
      });
    });
    this.popup.querySelector('[data-annotation-action=copy]')!.addEventListener('click', () => {
      void navigator.clipboard.writeText(annotation.content).catch(() => this.status(i18next.t('reader:inspector.couldNotCopy')));
    });
    this.popup.querySelector('[data-annotation-action=reference]')?.addEventListener('click', () => {
      this.onReference?.({ ...annotation, comment: this.drafts.get(annotation.id)?.comment ?? annotation.comment });
    });
    this.popup.querySelector('[data-annotation-action=delete]')!.addEventListener('click', () => {
      this.flush();
      void this.queue.then(() => this.remove(annotation.id)).catch(() => this.status(i18next.t('reader:inspector.couldNotDelete')));
    });
  }

  private renderTags(tags: string[]) {
    const container = this.popup.querySelector('.reader-annotation-tags')!;
    container.replaceChildren();
    for (const tag of tags) {
      const button = document.createElement('button'); button.type = 'button';
      button.textContent = `${tag} ×`; button.setAttribute('aria-label', i18next.t('reader:inspector.removeTag', { tag }));
      button.addEventListener('click', () => {
        const id = this.selected!;
        const current = this.drafts.get(id)?.tags ?? this.annotations.get(id)?.tags ?? tags;
        const next = current.filter(value => value !== tag);
        this.stage({ tags: next }); this.renderTags(next); this.flush();
      });
      container.append(button);
    }
  }

  private stage(patch: AnnotationPatch) {
    if (!this.selected) return;
    this.pending.set(this.selected, { ...this.pending.get(this.selected), ...patch });
    this.drafts.set(this.selected, { ...this.drafts.get(this.selected), ...patch });
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = window.setTimeout(() => { this.timer = null; this.flush(); }, 450);
    this.failed.delete(this.selected);
    this.status(i18next.t('reader:inspector.unsavedChanges'));
  }

  private flush() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    for (const [id, patch] of this.pending) {
      this.pending.delete(id);
      this.queue = this.queue.then(async () => {
        if (this.selected === id) this.status(i18next.t('reader:inspector.saving'));
        try {
          const annotation = await this.update(id, patch);
          this.annotations.set(id, annotation);
          this.failed.delete(id);
          const draft = this.drafts.get(id);
          if (draft) {
            for (const key of ['comment', 'tags', 'color'] as const) {
              if (key in patch && JSON.stringify(draft[key]) === JSON.stringify(patch[key])) delete draft[key];
            }
            if (!Object.keys(draft).length) this.drafts.delete(id);
          }
          if (this.selected === id) this.status(this.pending.has(id) ? i18next.t('reader:inspector.unsavedChanges') : this.drafts.has(id) ? i18next.t('reader:inspector.saving') : i18next.t('reader:inspector.saved'));
        } catch {
          this.failed.add(id);
          this.pending.set(id, { ...patch, ...this.pending.get(id) });
          if (this.selected === id) this.status(i18next.t('reader:inspector.couldNotSave'), true);
        }
      });
    }
  }

  private status(message: string, retry = false) {
    const status = this.popup.querySelector('.reader-annotation-save-status');
    if (!status) return;
    status.replaceChildren(document.createTextNode(message));
    if (retry) {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = i18next.t('reader:inspector.retry');
      button.addEventListener('click', () => this.flush()); status.append(button);
    }
  }

  private scheduleLayout() {
    if (this.frame || this.disposed) return;
    this.frame = requestAnimationFrame(() => { this.frame = 0; this.layout(); });
  }

  private layout() {
    this.root.querySelectorAll<HTMLElement>('.reader-annotation-list-item').forEach(item => item.setAttribute('aria-pressed', String(item.dataset.annotationId === this.selected)));
    const activeId = this.selected ?? this.contextTarget;
    const marks = activeId ? this.marks(activeId) : [];
    const rects = marks.map(mark => mark.getBoundingClientRect());
    if (!rects.length) { this.hoverCard.hide(); this.outline.hidden = true; return; }
    const area = marks[0].closest('.reader-page-area,.reader-reflow')!.getBoundingClientRect();
    const left = Math.max(area.left, Math.min(...rects.map(rect => rect.left)) - 3);
    const right = Math.min(area.right, Math.max(...rects.map(rect => rect.right)) + 3);
    const top = Math.max(area.top, Math.min(...rects.map(rect => rect.top)) - 3);
    const bottom = Math.min(area.bottom, Math.max(...rects.map(rect => rect.bottom)) + 3);
    if (bottom <= top || right <= left) { this.hoverCard.hide(); this.outline.hidden = true; return; }
    this.outline.hidden = false;
    Object.assign(this.outline.style, { left: `${left}px`, top: `${top}px`, width: `${right - left}px`, height: `${bottom - top}px` });
    if (this.selected) {
      this.hoverCard.show({ left, top, width: right - left, height: bottom - top });
    } else {
      this.hoverCard.hide();
    }
  }

  close() {
    this.commitTagInput?.(); this.commitTagInput = null;
    this.flush(); this.selected = null;
    this.hoverCard.hide();
    if (!this.contextTarget) this.outline.hidden = true;
    this.root.querySelectorAll('.reader-annotation-list-item[aria-pressed=true]').forEach(item => item.setAttribute('aria-pressed', 'false'));
  }

  destroy() {
    this.closeContextMenu();
    this.close(); this.disposed = true; this.events.abort();
    this.mutations.disconnect(); this.resize.disconnect();
    if (this.frame) cancelAnimationFrame(this.frame);
    this.hoverCard.destroy(); this.popup.remove(); this.contextMenu.remove(); this.outline.remove();
  }
}
