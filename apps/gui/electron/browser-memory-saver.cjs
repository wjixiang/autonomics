function canDiscardDocument() {
  if (!document.body || document.querySelector("iframe, frame, [contenteditable]")) return false;
  for (const control of document.querySelectorAll("input, textarea, select, audio, video")) {
    if (control instanceof HTMLMediaElement) {
      if (!control.paused && !control.ended) return false;
    } else if (control instanceof HTMLSelectElement) {
      const options = [...control.options];
      const defaultOption = options.findLastIndex(option => option.defaultSelected);
      if (control.multiple ? options.some(option => option.selected !== option.defaultSelected)
        : control.selectedIndex !== Math.max(0, defaultOption)) return false;
    } else if (control instanceof HTMLInputElement && ["radio", "checkbox"].includes(control.type)) {
      if (control.checked !== control.defaultChecked || control.indeterminate) return false;
    } else if (control.value !== control.defaultValue) return false;
  }
  return !document.querySelector("input[type=file]")?.files?.length;
}

function canDiscardBrowserDocument(page) {
  return page.executeJavaScriptInIsolatedWorld(142, [{ code: `(${canDiscardDocument})()` }]);
}

module.exports = { canDiscardBrowserDocument };
