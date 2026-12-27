import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  fetchBibFulltextRaw,
  gatewayRequest,
  uploadBibAttachment,
} from "@/gateway";
import { Button } from "@/components/ui/button";
import { SearchDialog } from "./search-dialog";
import {
  catalog,
  inventory,
  type Inventory,
  type ManagedFile,
} from "./daily-model";

export function CompareFiles({
  files,
  close,
}: {
  files: ManagedFile[];
  close: () => void;
}) {
  const [urls, setUrls] = useState<string[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    const blobs: string[] = [];
    void Promise.all(
      files.map(async (f) => {
        const { bytes } = await fetchBibFulltextRaw(f.id, f.key, f.hash);
        if (!live) return "";
        const url = URL.createObjectURL(
          new Blob([new Uint8Array(bytes)], { type: "application/pdf" }),
        );
        blobs.push(url);
        return url;
      }),
    )
      .then((v) => {
        if (live) setUrls(v);
      })
      .catch((e) => setError(String(e)));
    return () => {
      live = false;
      blobs.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [files]);
  return (
    <SearchDialog title="PDF × 2" onClose={close}>
      <div className="grid grid-cols-2">
        {error ||
          urls.map((url, i) => (
            <iframe
              className="h-[68vh] w-full"
              key={url}
              title={files[i].title}
              src={url}
            />
          ))}
      </div>
    </SearchDialog>
  );
}
export function AttachmentCare() {
  const { i18n } = useTranslation();
  const l = (a: string, b: string) => (i18n.language.startsWith("zh") ? b : a);
  const [report, show] = useState<Inventory>();
  const [template, edit] = useState("{year} - {title} - {key}");
  const [selection, select] = useState<ManagedFile[]>([]);
  const [busy, work] = useState(false);
  const [error, fail] = useState("");
  const run = async (task?: () => Promise<unknown>) => {
    try {
      work(true);
      fail("");
      await task?.();
      show(await inventory(true));
    } catch (e) {
      fail(String(e));
    } finally {
      work(false);
    }
  };
  const counts = new Map<string, number>();
  report?.files.forEach((f) =>
    counts.set(f.hash, (counts.get(f.hash) ?? 0) + 1),
  );
  return (
    <details className="rounded border p-2">
      <summary>{l("Attachment maintenance", "附件维护")}</summary>
      <fieldset disabled={busy} className="space-y-2">
        <Button size="sm" onClick={() => void run()}>
          {l("Scan files", "扫描附件")}
        </Button>
        {report && (
          <>
            <label>
              {l("Display name template", "显示名模板")}{" "}
              <input
                className="border"
                value={template}
                onChange={(e) => edit(e.target.value)}
              />
            </label>
            <p>
              {l("Unreferenced files (read only)", "孤立文件（只读）")} ·{" "}
              {report.orphans?.length}
            </p>
            <ul>
              {report.orphans?.map((path) => (
                <li key={path}>{path}</li>
              ))}
            </ul>
            {report.files.map((f) => {
              const action = (data: object) =>
                gatewayRequest("POST", "/bib/maintenance/attachments", {
                  id: f.id,
                  key: f.key,
                  ...data,
                });
              return (
                <div className="break-all border-t py-2" key={f.key}>
                  <strong>{f.title}</strong> · {f.original} · {f.added} ·{" "}
                  {f.size} B · {f.status} {f.preferred ? "★" : ""}
                  <p className="text-xs">
                    {f.hash}{" "}
                    {f.hash &&
                      counts.get(f.hash)! > 1 &&
                      l("Duplicate bytes", "重复字节")}
                  </p>
                  {f.id &&
                    (f.missing ? (
                      <Button
                        size="xs"
                        onClick={() => void run(() => action({ scan: true }))}
                      >
                        {l("Missing · restore by hash", "缺件 · 按哈希重定位")}
                      </Button>
                    ) : (
                      <>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() =>
                            void run(async () => {
                              const article = (await catalog()).find(
                                (a) => a.id === f.id,
                              );
                              if (article)
                                await action({
                                  title: template
                                    .replaceAll(
                                      "{year}",
                                      String(article.year ?? ""),
                                    )
                                    .replaceAll("{title}", () => article.title)
                                    .replaceAll("{key}", f.key),
                                });
                            })
                          }
                        >
                          {l("Rename", "重命名")}
                        </Button>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() =>
                            void run(() =>
                              gatewayRequest(
                                "POST",
                                `/bib/articles/${encodeURIComponent(f.id)}/attachments/${encodeURIComponent(f.key)}/fulltext/reextract`,
                              ),
                            )
                          }
                        >
                          {l("Retry extraction", "重试提取")}
                        </Button>
                        {/\.pdf$/i.test(f.original) && (
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() =>
                              select(
                                selection.includes(f) ? [] : [...selection, f],
                              )
                            }
                          >
                            {selection.includes(f) ? "✓" : l("Compare", "比较")}
                          </Button>
                        )}
                        <label className="block">
                          {l("Replace as new version", "替换为新版本")}{" "}
                          <input
                            type="file"
                            accept=".pdf"
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              if (file)
                                void run(() =>
                                  uploadBibAttachment(f.id, file, {
                                    preferred: true,
                                    title: file.name,
                                  }),
                                );
                            }}
                          />
                        </label>
                      </>
                    ))}
                </div>
              );
            })}
          </>
        )}
      </fieldset>
      {selection.length === 2 && (
        <CompareFiles files={selection} close={() => select([])} />
      )}
      {busy && <p role="status">…</p>}
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
