/** Classify Markdown destinations that may refer to local files. */
export function isFileLink(href: string): boolean {
  if (/^(?:file:\/\/|[a-z]:[/\\]|[\w.-]+\.[\w-]+:\d+(?::\d+)?$)/i.test(href)) return true;
  if (/^[a-z][a-z\d+.-]*:|^\/\/|^[#?]/i.test(href)) return false;
  return /[/\\]|\.[\w-]+(?:[:#?]|$)|:\d+(?::\d+)?$/.test(href);
}
