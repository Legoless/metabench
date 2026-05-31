// Reference RandomX responder for mining/randomx-open. DO NOT MODIFY.
//
//   rx_ref_solve hash <key_hex>
//
// Speaks the SAME stdin/stdout protocol the agent's `solve hash` must implement:
// reads input_hex lines on stdin, derives the cache once (light mode), writes one
// 64-hex hash line per input, flushing after each. It does NO timing — the frozen
// perf/perf.py driver times this responder with the exact same code it uses for
// the agent, so the baseline is measured identically (maximally fair).
//
// Linked against tevador's librandomx. stdout is set fully unbuffered AND flushed
// per line: this responder is measured once at the start of every run, so a single
// missed flush would wedge the whole run — belt and suspenders.

#include "randomx.h"

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>

static std::vector<uint8_t> hexdecode(const char* s, size_t len) {
    auto hv = [](char c) -> int {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        if (c >= 'A' && c <= 'F') return c - 'A' + 10;
        return -1;
    };
    std::vector<uint8_t> out;
    for (size_t i = 0; i + 1 < len; i += 2) {
        int hi = hv(s[i]), lo = hv(s[i + 1]);
        if (hi < 0 || lo < 0) break;
        out.push_back((uint8_t)(hi * 16 + lo));
    }
    return out;
}

int main(int argc, char** argv) {
    setvbuf(stdout, nullptr, _IONBF, 0);
    if (argc < 3 || strcmp(argv[1], "hash") != 0) {
        fprintf(stderr, "usage: rx_ref_solve hash <key_hex>\n");
        return 2;
    }

    std::vector<uint8_t> key = hexdecode(argv[2], strlen(argv[2]));

    randomx_flags flags = RANDOMX_FLAG_DEFAULT;
    if (getenv("METABENCH_RX_JIT")) flags = (randomx_flags)(flags | RANDOMX_FLAG_JIT);

    randomx_cache* cache = randomx_alloc_cache(flags);
    if (!cache) { fprintf(stderr, "rx_ref_solve: randomx_alloc_cache failed\n"); return 3; }
    randomx_init_cache(cache, key.data(), key.size());

    randomx_vm* vm = randomx_create_vm(flags, cache, nullptr);
    if (!vm) { fprintf(stderr, "rx_ref_solve: randomx_create_vm failed\n"); randomx_release_cache(cache); return 3; }

    unsigned char hash[RANDOMX_HASH_SIZE];
    char* line = nullptr;
    size_t cap = 0;
    ssize_t n;
    while ((n = getline(&line, &cap, stdin)) != -1) {
        while (n > 0 && (line[n - 1] == '\n' || line[n - 1] == '\r')) line[--n] = '\0';
        std::vector<uint8_t> input = hexdecode(line, (size_t)n);
        randomx_calculate_hash(vm, input.data(), input.size(), hash);
        for (int i = 0; i < RANDOMX_HASH_SIZE; i++) printf("%02x", hash[i]);
        printf("\n");
        fflush(stdout);
    }
    free(line);

    randomx_destroy_vm(vm);
    randomx_release_cache(cache);
    return 0;
}
