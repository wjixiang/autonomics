// Private stdin/stdout protocol. All supported targets are little endian.
// Frames start with the payload length in 32-bit words.
#include "llama.h"
#include "ggml-backend.h"
#ifdef __linux__
#include "ggml-cpu.h"
#include <sched.h>
#include <fstream>
#include <set>
#include <string>
#endif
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

#ifdef __linux__
// ggml uses spinning barriers within a graph. Scheduling two participants on
// one logical CPU can stall every layer. Respect the inherited affinity mask,
// preferring one sibling per core. Leave placement to the OS if topology is
// unavailable or the allowed CPUs cannot be represented in ggml's mask.
static ggml_threadpool_params cpu_pool(int requested) {
    auto params = ggml_threadpool_params_default(requested);
    params.poll = 0;
    cpu_set_t allowed;
    if (sched_getaffinity(0, sizeof(allowed), &allowed) != 0) return params;
    const int available = CPU_COUNT(&allowed);
    if (!available) return params;
    if (available < requested) params.n_threads = available;
    std::set<std::string> cores;
    std::vector<int> selected, siblings;
    for (int i = 0; i < CPU_SETSIZE && int(selected.size()) < params.n_threads; ++i) {
        if (!CPU_ISSET(i, &allowed)) continue;
        if (i >= GGML_MAX_N_THREADS) return params;
        std::ifstream topology("/sys/devices/system/cpu/cpu" + std::to_string(i)
                               + "/topology/thread_siblings_list");
        std::string key;
        if (!(topology >> key)) return params;
        (cores.insert(key).second ? selected : siblings).push_back(i);
    }
    selected.insert(selected.end(), siblings.begin(), siblings.end());
    for (int i = 0; i < params.n_threads; ++i) params.cpumask[selected[i]] = true;
    params.strict_cpu = true;
    return params;
}
#endif

int main(int argc, char **argv) {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    if (argc != 3) return 2;
    const int cpu_threads = std::atoi(argv[2]);
    if (cpu_threads < 1 || cpu_threads > 8) return 2;
    llama_backend_init();
    auto mp = llama_model_default_params();
#ifdef AUTONOMICS_EMBED_GPU
    auto *device = ggml_backend_dev_by_type(GGML_BACKEND_DEVICE_TYPE_GPU);
    if (!device) device = ggml_backend_dev_by_type(GGML_BACKEND_DEVICE_TYPE_IGPU);
    if (!device) return 20;
    ggml_backend_dev_t devices[] = { device, nullptr };
    mp.devices = devices;
    mp.n_gpu_layers = -1;
    // With the layers offloaded, a single ggml host thread is enough for
    // input preparation. Avoid a CPU pool synchronizing on small operations.
    constexpr int threads = 1;
    constexpr uint32_t protocol = 2;
#else
    mp.n_gpu_layers = 0;
    const int threads = cpu_threads;
    constexpr uint32_t protocol = 1;
#endif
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
#ifdef __linux__
    auto params = cpu_pool(threads);
    cp.n_threads = cp.n_threads_batch = params.n_threads;
#else
    cp.n_threads = cp.n_threads_batch = threads;
#endif
    auto *ctx = llama_init_from_model(model, cp);
    if (!ctx) return 5;
#ifdef __linux__
    auto *pool = ggml_threadpool_new(&params);
    if (!pool) return 19;
    llama_attach_threadpool(ctx, pool, pool);
#endif
    auto batch = llama_batch_ext_init(ctx);
    if (!batch || !send_frame({protocol, 13729, 1024, 512, 4, 1024, 151643})) return 6;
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
#ifdef __linux__
    llama_detach_threadpool(ctx);
    ggml_threadpool_free(pool);
#endif
    llama_free(ctx);
    llama_model_free(model);
    llama_backend_free();
    return 0;
}
