// Diagnostic comparison only. Production uses the pinned tokenizer.json.
#include "llama.h"
#include <cstdio>
#include <string>
#include <vector>
int main(int argc, char **argv) {
    if (argc != 2)
        return 2;
    ggml_backend_load_all();
    llama_backend_init();
    auto params = llama_model_default_params();
    params.vocab_only = true;
    auto *model = llama_model_load_from_file(argv[1], params);
    if (!model)
        return 3;
    auto *vocab = llama_model_get_vocab(model);
    int32_t size;
    while (fread(&size, sizeof(size), 1, stdin) == 1) {
        if (size < 0 || size > 65536)
            return 4;
        std::string text(size, ' ');
        if (fread(text.data(), 1, size, stdin) != size_t(size))
            return 5;
        std::vector<llama_token> ids(size + 8);
        auto n = llama_tokenize(vocab, text.data(), size, ids.data(), ids.size(), true, true);
        if (n < 0)
            return 6;
        if (fwrite(&n, sizeof(n), 1, stdout) != 1 ||
            fwrite(ids.data(), sizeof(llama_token), n, stdout) != size_t(n))
            return 7;
    }
    llama_model_free(model);
    llama_backend_free();
}
