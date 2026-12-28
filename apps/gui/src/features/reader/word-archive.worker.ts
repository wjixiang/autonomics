import { strToU8, unzipSync, zipSync } from "fflate";

self.onmessage = ({ data }: MessageEvent<{ bytes: Uint8Array; source: string }>) => {
  const files = unzipSync(data.bytes);
  files["word/document.xml"] = strToU8(data.source);
  const result = zipSync(files);
  self.postMessage(result, { transfer: [result.buffer] });
};
