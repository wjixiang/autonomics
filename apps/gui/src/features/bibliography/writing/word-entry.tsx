/// <reference types="office-js" />
import { createRoot } from "react-dom/client";
import { useState } from "react";
import Editor from "./editor";
import { wordHost } from "./word";
import type { Request } from "./model";
const host = wordHost();
function Pair() {
  const [request, setRequest] = useState<Request>();
  const [error, setError] = useState("");
  if (request)
    return (
      <>
        <button onClick={() => setRequest(undefined)}>断开 / Disconnect</button>
        <Editor request={request} host={host} ids={[]} />
      </>
    );
  return (
    <form
      className="bib-writing"
      onSubmit={async (event) => {
        event.preventDefault();
        const input = event.currentTarget.elements.namedItem(
          "token",
        ) as HTMLInputElement;
        const token = input.value.trim();
        input.value = "";
        const send: Request = async (method, path, body) => {
          const response = await fetch("/api/v1/bib" + path, {
            method,
            redirect: "error",
            credentials: "omit",
            cache: "no-store",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer " + token,
            },
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          if (!response.ok)
            throw Error("Gateway " + response.status + " · " + path);
          return response.json();
        };
        try {
          const health = await send("GET", "/health");
          if (typeof health.article_count !== "number")
            throw Error("Unexpected Gateway");
          setRequest(() => send);
        } catch (e) {
          setError(String(e));
        }
      }}
    >
      <strong>Autonomics · {location.origin}</strong>
      <label>
        网关令牌 / Gateway token{" "}
        <input type="password" autoComplete="off" name="token" required />
      </label>
      <button className="primary">配对 / Connect</button>
      <p role="alert">{error}</p>
    </form>
  );
}
Office.onReady((info) => {
  const root = createRoot(document.getElementById("root")!);
  root.render(
    info.host === Office.HostType.Word &&
      Office.context.requirements.isSetSupported("WordApi", "1.5") ? (
      <Pair />
    ) : (
      <p>Requires WordApi 1.5</p>
    ),
  );
});
