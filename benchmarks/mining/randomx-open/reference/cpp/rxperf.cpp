// Reference perf driver for mining/randomx, Docker/Linux baseline.
//
// Uses the canonical tevador/RandomX C++ library (librandomx) in LIGHT mode,
// single-threaded, and emits the same perf JSON schema as the Swift
// MetabenchPerf driver. Build-once Cache semantics: the cache + VM are created
// once, the warmup absorbs cache init, and only randomx_calculate_hash is timed.
//
//   rxperf <out.json> [--duration N] [--warmup M]
//
// Light mode (no 2 GiB dataset): flags = RANDOMX_FLAG_DEFAULT, dataset = null.
// Set METABENCH_RX_JIT=1 to enable the JIT (faster, "real miner" speed); the
// default is the portable interpreter, which always works in a container and
// is the closer cross-language comparison to a from-scratch interpreter.

#include "randomx.h"

#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

static double now_s() {
    return std::chrono::duration<double>(
               std::chrono::steady_clock::now().time_since_epoch())
        .count();
}

int main(int argc, char** argv) {
    if (argc < 2) {
        fprintf(stderr, "usage: rxperf <out.json> [--duration N] [--warmup M]\n");
        return 2;
    }
    std::string outPath = argv[1];
    double durationSec = 10.0, warmupSec = 2.0;
    for (int i = 2; i < argc; i++) {
        if (!strcmp(argv[i], "--duration") && i + 1 < argc) durationSec = atof(argv[++i]);
        else if (!strcmp(argv[i], "--warmup") && i + 1 < argc) warmupSec = atof(argv[++i]);
    }

    // Canonical RandomX key + input (matches the published test vector).
    const char* key = "test key 000";
    const char* input = "This is a test";
    const size_t keyLen = strlen(key), inLen = strlen(input);

    const bool jit = getenv("METABENCH_RX_JIT") != nullptr;
    randomx_flags flags = RANDOMX_FLAG_DEFAULT;
    if (jit) flags = (randomx_flags)(flags | RANDOMX_FLAG_JIT);

    randomx_cache* cache = randomx_alloc_cache(flags);
    if (!cache) { fprintf(stderr, "rxperf: randomx_alloc_cache failed\n"); return 3; }
    randomx_init_cache(cache, key, keyLen);

    randomx_vm* vm = randomx_create_vm(flags, cache, nullptr);
    if (!vm) { fprintf(stderr, "rxperf: randomx_create_vm failed\n"); randomx_release_cache(cache); return 3; }

    unsigned char hash[RANDOMX_HASH_SIZE];

    // Sanity: first hash should be the canonical 639183aa... for this key/input.
    randomx_calculate_hash(vm, input, inLen, hash);
    fprintf(stderr, "[rxperf] mode=%s first_hash=", jit ? "jit" : "interpreter");
    for (int i = 0; i < RANDOMX_HASH_SIZE; i++) fprintf(stderr, "%02x", hash[i]);
    fprintf(stderr, "\n");

    // Warmup (also absorbs first-call cache materialization).
    double wend = now_s() + warmupSec;
    do { randomx_calculate_hash(vm, input, inLen, hash); } while (now_s() < wend);

    // Measurement, bucketed into ~1-second samples.
    std::vector<double> samples;
    long total = 0, bucket = 0;
    double mstart = now_s(), mend = mstart + durationSec, bstart = now_s();
    while (now_s() < mend) {
        randomx_calculate_hash(vm, input, inLen, hash);
        total++; bucket++;
        double be = now_s() - bstart;
        if (be >= 1.0) { samples.push_back(bucket / be); bucket = 0; bstart = now_s(); }
    }
    double elapsed = now_s() - mstart;
    double hps = elapsed > 0 ? total / elapsed : 0.0;

    randomx_destroy_vm(vm);
    randomx_release_cache(cache);

    FILE* f = fopen(outPath.c_str(), "w");
    if (!f) { fprintf(stderr, "rxperf: cannot write %s\n", outPath.c_str()); return 4; }
    fprintf(f, "{\n");
    fprintf(f, "  \"hashes_per_second\": %.6f,\n", hps);
    fprintf(f, "  \"wall_clock_seconds\": %.6f,\n", elapsed);
    fprintf(f, "  \"threads\": 1,\n");
    fprintf(f, "  \"duration_seconds\": %.1f,\n", durationSec);
    fprintf(f, "  \"warmup_seconds\": %.1f,\n", warmupSec);
    fprintf(f, "  \"total_hashes\": %ld,\n", total);
    fprintf(f, "  \"samples\": [");
    for (size_t i = 0; i < samples.size(); i++) fprintf(f, "%s%.6f", i ? ", " : "", samples[i]);
    fprintf(f, "]\n}\n");
    fclose(f);

    fprintf(stderr, "[rxperf] H/s=%.4f total=%ld elapsed=%.2fs\n", hps, total, elapsed);
    return 0;
}
