import { useState } from "react";
import { gatewayRequest } from "@/gateway";
import { Replica } from "./client";
export default function Publish({ ids }: { ids: string[] }) {
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  async function run(action: () => Promise<string>) {
    setBusy(true);
    setStatus("");
    try {
      setStatus(await action());
    } catch (e) {
      setStatus(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <fieldset disabled={busy} className="grid gap-3 text-sm">
      <p>
        创建隔离副本。成员仅使用各自的密钥，请勿分享 Gateway
        令牌。跨设备部署需启用 Gateway 认证和 HTTPS。
      </p>
      <input
        className="border p-2"
        placeholder="新库名称或已恢复的库 ID"
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <div className="flex gap-4">
        {["create", "recover"].map((op) => (
          <button
            key={op}
            disabled={!name}
            onClick={() => {
              if (
                op === "recover" &&
                !confirm("重置此库所有成员和设备，保留文献与审计？")
              )
                return;
              void run(async () => {
                const data = (await gatewayRequest("POST", "/replica/admin", {
                  op,
                  name,
                  library: name,
                })) as { key: string };
                setKey(data.key);
                return "请立即保管密钥，关闭后不再显示。";
              });
            }}
          >
            {op === "create" ? "创建个人副本" : "恢复后重新配对"}
          </button>
        ))}
      </div>
      <input
        className="border p-2"
        placeholder="库成员密钥"
        value={key}
        onChange={(e) => setKey(e.target.value)}
      />
      <button
        disabled={!key || !ids.length}
        onClick={() =>
          run(async () => {
            const client = await Replica.open(key.trim());
            try {
              if (
                !client.state.last ||
                client.state.locked ||
                client.state.paused ||
                client.state.failure ||
                !["Owner", "Admin", "Editor"].includes(client.state.role)
              )
                throw Error("请先确认连接和写入权限");
              let count = 0;
              for (const id of ids) {
                if (client.rows()[id]) continue;
                const { article } = (await gatewayRequest(
                  "GET",
                  "/bib/articles/" + encodeURIComponent(id),
                )) as { article: Record<string, unknown> };
                const { title, authors, year, identifiers, keywords } = article;
                await client.queue(id, {
                  patch: { title, authors, year, identifiers, keywords },
                });
                count++;
              }
              await client.sync();
              return "已复制 " + count + " 条，已有条目保持原样";
            } finally {
              client.close();
            }
          })
        }
      >
        复制选中条目的题名、作者、年份、标识符和关键词（{ids.length}）
      </button>
      <p role="status">{status}</p>
      <a
        className="underline"
        href="/assets/replica/index.html"
        target="_blank"
        rel="noreferrer"
      >
        打开多端阅读与成员管理
      </a>
    </fieldset>
  );
}
