# Local semantic search with Harrier

Keyword search works without a model. Use it for identifiers or exact terms. Hybrid search can also find paraphrases and passages in another language. The gateway shares a single optional 651 MB model between libraries. Installing it leaves indexing and existing Ollama configurations unchanged.

1. In system settings find **Harrier OSS v1 0.6B**. Check that installation is available and the native worker is present. On x86_64, the CPU must support AVX2, BMI2, FMA, F16C and SSE4.2. If missing, reinstall the complete application package. A paused rollout still allows existing models and keyword searches.
2. By default, installation downloads the pinned Q8_0 files (`harrier-q8_0.gguf` and `tokenizer.json`) over HTTPS from the public Hugging Face repository `wjixiang/harrier-oss-v1-0.6b-gguf` (honoring `HF_ENDPOINT`, or `HF_HUB_OFFLINE=1` to disable automatic downloads). Administrators can override the download base URL with `AUTONOMICS_EMBEDDING_MIRROR`, or place matching release files in `embeddings/inbox/` under the gateway state directory. The inbox takes priority when present. Allow space for staging, the downloaded copy and indexes.
3. Install, wait for the job to finish, then run the self-test. The gateway verifies sizes and hashes and runs inference. After success, you can move the inbox copy away. Retrieval works offline. The CLI equivalents are `autonomics embedding install`, `autonomics embedding status` and `autonomics embedding probe`.
4. Preview and confirm each library separately. Start with titles and abstracts for bibliography. Include annotations and full text only when needed. During migration, permit continued access to the old endpoint only if appropriate. In the Wiki sidebar choose Markdown and optionally notes. Wait for the index to be ready. Search by topic, retain hard filters and open the matching source to check evidence. Repeat the search after edits.

## Check which device is running

In **Settings → Embedding → Built-in model**, choose **Auto (prefer GPU)** or **CPU only**. Run the self-test to see the device used for that request. The CLI command `autonomics embedding status` shows the current `active_device`, which is empty after idle unloading. Tokenization and index writes still use the CPU.

If `gpu_fallback` is `gpu_worker_missing`, install the complete application package or [build both workers](../crates/embedding-runtime/README.md) next to the running gateway. Auto mode will try the new worker on the next batch. For a GPU driver or inference failure, resolve the issue, run `autonomics embedding unload`, then run `autonomics embedding probe`. Switching devices preserves existing indexes.

## Pause and resume

Switch to keywords when an index is unavailable. Disable and resume indexing without purging data. Check the binding again after changing workspaces. Run `autonomics embedding unload` to release the worker. Removal is blocked while libraries still reference the model. Administrators can set `AUTONOMICS_HARRIER_STOP_INSTALLS=1` and restart the gateway to pause installations. Remove the variable and restart to restore the release's policy.

[中文指南](harrier_zh.md) · [Model license](../scripts/harrier/MODEL-LICENSE.txt)
