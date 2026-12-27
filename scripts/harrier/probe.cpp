// PR1 offline benchmark, not the production protocol. Input is one batch of
// pre-tokenized sequences per frame. Native-endian int32 on Linux x86_64.
#include "llama.h"
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>

static bool read_i32(int32_t &n) { return fread(&n, sizeof(n), 1, stdin) == 1; }

int main(int argc, char **argv) {
    if ((argc != 3 && (argc != 4 || strcmp(argv[3], "--shared"))) ||
        (strcmp(argv[2], "gpu") && strcmp(argv[2], "cpu")))
        return 2;
    const bool gpu = !strcmp(argv[2], "gpu");
    ggml_backend_load_all();
    llama_backend_init();
    if (gpu && !llama_supports_gpu_offload())
        return 3;
    auto mp = llama_model_default_params();
    mp.n_gpu_layers = gpu ? 99 : 0;
    auto *model = llama_model_load_from_file(argv[1], mp);
    if (!model || llama_model_n_embd_out(model) != 1024)
        return 4;
    auto *vocab = llama_model_get_vocab(model);
    if (llama_vocab_eos(vocab) != 151643)
        return 5;
    auto cp = llama_context_default_params();
    cp.embeddings = true;
    cp.pooling_type = LLAMA_POOLING_TYPE_LAST;
    cp.n_ctx = cp.n_batch = cp.n_ubatch = gpu ? 2048 : 1024;
    cp.n_seq_max = gpu ? 64 : 4;
    // Independent 512-token CPU slots avoid batch-shape drift on Q8.
    cp.kv_unified = gpu || argc == 4;
    if (!cp.kv_unified)
        cp.n_ctx = 512 * cp.n_seq_max;
    cp.n_threads = cp.n_threads_batch = 8;
    if (const char *threads = std::getenv("HARRIER_THREADS")) {
        if (!strcmp(threads, "16"))
            cp.n_threads = cp.n_threads_batch = 16;
        else if (strcmp(threads, "8"))
            return 16;
    }
    auto *ctx = llama_init_from_model(model, cp);
    if (!ctx)
        return 6;
    auto batch = llama_batch_ext_init(ctx);
    puts("READY");
    fflush(stdout);
    int32_t n;
    while (read_i32(n)) {
        if (n < 1 || n > int(cp.n_seq_max))
            return 7;
        llama_batch_ext_clear(batch);
        int count = 0;
        for (int s = 0; s < n; ++s) {
            int32_t len;
            if (!read_i32(len) || len < 1 || len > 512 || count + len > int(cp.n_batch))
                return 8;
            count += len;
            for (llama_pos i = 0; i < len; ++i) {
                int32_t token;
                if (!read_i32(token) || token < 0 || token >= llama_vocab_n_tokens(vocab))
                    return 9;
                if (i == len - 1 && token != llama_vocab_eos(vocab))
                    return 10;
                const auto j = llama_batch_ext_add_token(batch, s, token);
                if (j < 0 || !llama_batch_ext_set_pos(batch, j, &i) ||
                    !llama_batch_ext_set_output_embd(batch, j, true))
                    return 15;
            }
        }
        llama_memory_clear(llama_get_memory(ctx), false);
        if (llama_process(ctx, LLAMA_PROCESS_TYPE_DECODE, batch))
            return 11;
        std::vector<float> out(1024 * n);
        for (int s = 0; s < n; ++s) {
            const float *v = llama_get_embeddings_seq(ctx, s);
            if (!v)
                return 12;
            double sum = 0;
            for (int i = 0; i < 1024; ++i)
                sum += double(v[i]) * v[i];
            if (!(sum > 0) || !std::isfinite(sum))
                return 13;
            const float scale = 1.0 / std::sqrt(sum);
            for (int i = 0; i < 1024; ++i)
                out[1024 * s + i] = v[i] * scale;
        }
        if (fwrite(out.data(), sizeof(float), out.size(), stdout) != out.size() || fflush(stdout))
            return 14;
    }
    llama_batch_ext_free(batch);
    llama_free(ctx);
    llama_model_free(model);
    llama_backend_free();
    return 0;
}
