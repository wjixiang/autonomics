// Private stdin/stdout protocol. All supported targets are little endian.
// Frames start with the payload length in 32-bit words.
#include "llama.h"
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

static bool send_frame(const std::vector<uint32_t>& words) {
    const uint32_t size = uint32_t(words.size());
    return fwrite(&size, 4, 1, stdout) && fwrite(words.data(), 4, size, stdout) == size
        && !fflush(stdout);
}

int main(int argc, char **argv) {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    if (argc != 3) return 2;
    const int threads = std::atoi(argv[2]);
    if (threads < 1 || threads > 8) return 2;
    llama_backend_init();
    auto mp = llama_model_default_params();
    mp.n_gpu_layers = 0;
    auto *model = llama_model_load_from_file(argv[1], mp);
    if (!model || llama_model_n_embd_out(model) != 1024) return 3;
    auto *vocab = llama_model_get_vocab(model);
    if (llama_vocab_eos(vocab) != 151643) return 4;
    auto cp = llama_context_default_params();
    cp.embeddings = true;
    cp.pooling_type = LLAMA_POOLING_TYPE_LAST;
    cp.n_batch = cp.n_ubatch = 1024;
    cp.n_seq_max = 4;
    cp.kv_unified = false;
    cp.n_ctx = 512 * cp.n_seq_max;
    cp.n_threads = cp.n_threads_batch = threads;
    auto *ctx = llama_init_from_model(model, cp);
    if (!ctx) return 5;
    auto batch = llama_batch_ext_init(ctx);
    if (!batch || !send_frame({1, 13729, 1024, 512, 4, 1024, 151643})) return 6;
    uint32_t size;
    while (fread(&size, 4, 1, stdin)) {
        if (size < 5 || size > 1034) return 7;
        std::vector<uint32_t> input(size);
        if (fread(input.data(), 4, size, stdin) != size) return 8;
        const uint32_t n = input[1];
        if (!n || n > 4) return 9;
        std::vector<uint32_t> out{input[0], n};
        llama_batch_ext_clear(batch);
        uint32_t at = 2, total = 0;
        for (uint32_t s = 0; s < n; ++s) {
            if (at + 2 > size || input[at++] != s) return 10;
            const auto len = input[at++];
            total += len;
            if (!len || len > 512 || total > 1024 || at + len > size ||
                input[at + len - 1] != 151643) return 11;
            for (llama_pos pos = 0; pos < int(len); ++pos) {
                auto id = input[at++];
                if (id >= uint32_t(llama_vocab_n_tokens(vocab))) return 12;
                auto j = llama_batch_ext_add_token(batch, s, id);
                if (j < 0 || !llama_batch_ext_set_pos(batch, j, &pos) ||
                    !llama_batch_ext_set_output_embd(batch, j, true)) return 13;
            }
        }
        if (at != size) return 14;
        llama_memory_clear(llama_get_memory(ctx), false);
        if (llama_process(ctx, LLAMA_PROCESS_TYPE_DECODE, batch)) return 15;
        for (uint32_t s = 0; s < n; ++s) {
            const float *v = llama_get_embeddings_seq(ctx, s);
            if (!v) return 16;
            double sum = 0;
            for (int i = 0; i < 1024; ++i) sum += double(v[i]) * v[i];
            if (!(sum > 0) || !std::isfinite(sum)) return 17;
            const float scale = 1.0 / std::sqrt(sum);
            out.push_back(s);
            for (int i = 0; i < 1024; ++i) {
                float value = v[i] * scale;
                uint32_t bits;
                std::memcpy(&bits, &value, 4);
                out.push_back(bits);
            }
        }
        if (!send_frame(out)) return 18;
    }
    llama_batch_ext_free(batch);
    llama_free(ctx);
    llama_model_free(model);
    llama_backend_free();
    return 0;
}
