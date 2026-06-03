// metabench CryptoNight reference perf driver + self-check.
//
//   cnperf <out.json> [--variant N] [--duration S] [--warmup S] [--input hex]
//   cnperf verify <variant> <input_hex> <expected_hex>
//   cnperf hash <variant> [input_hex]
//
// Links the canonical Monero CryptoNight (cn_slow_hash), built portable (soft-AES,
// -DNO_AES) so it runs on arm64 Linux. Used ONLY as the perf baseline in the
// reference image — the agent's code never runs here. `verify` mode lets the image
// build self-check against the committed XMRig vectors and fail loudly if wrong.

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cstdint>
#include <ctime>
#include <string>
#include <vector>

extern "C" void cn_slow_hash(const void *data, size_t length, char *hash,
                             int variant, int prehashed, uint64_t height);

static double now_s() {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec + (double)ts.tv_nsec / 1e9;
}

static int hv(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  c |= 32;
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return -1;
}

static std::vector<unsigned char> unhex(const std::string &h) {
  std::vector<unsigned char> o;
  for (size_t i = 0; i + 1 < h.size(); i += 2) o.push_back((hv(h[i]) << 4) | hv(h[i + 1]));
  return o;
}

static std::string tohex(const unsigned char *b, int n) {
  static const char *d = "0123456789abcdef";
  std::string s;
  for (int i = 0; i < n; i++) { s += d[b[i] >> 4]; s += d[b[i] & 15]; }
  return s;
}

// XMRig canonical "xmrig76" 76-byte block (matches the harness's hardcoded input).
static const char *CANON =
    "0305a0dbd6bf05cf16e503f3a66f78007cbf34144332ecbfc22ed95c8700383b"
    "309ace1923a0964b00000008ba939a62724c0d7581fce5761e9d8a0e6a1c3f92"
    "4fdd8493d1115649c05eb601";

int main(int argc, char **argv) {
  if (argc >= 2 && std::strcmp(argv[1], "verify") == 0) {
    if (argc < 5) { fprintf(stderr, "usage: cnperf verify <variant> <input_hex> <expected_hex>\n"); return 2; }
    int variant = atoi(argv[2]);
    auto in = unhex(argv[3]);
    unsigned char out[32];
    cn_slow_hash(in.data(), in.size(), (char *)out, variant, 0, 0);
    std::string got = tohex(out, 32);
    if (got == argv[4]) { fprintf(stderr, "[cnperf] verify v%d OK %s\n", variant, got.c_str()); return 0; }
    fprintf(stderr, "[cnperf] verify v%d FAIL got=%s want=%s\n", variant, got.c_str(), argv[4]);
    return 1;
  }

  // `hash` mode: compute one cn_slow_hash and print the 32-byte digest as hex.
  // Used by the reference-as-oracle correctness path (tests/oracle.py) to produce
  // the TRUSTED truth over seeded inputs. Defaults to CANON when input_hex omitted.
  if (argc >= 2 && std::strcmp(argv[1], "hash") == 0) {
    if (argc < 3) { fprintf(stderr, "usage: cnperf hash <variant> [input_hex]\n"); return 2; }
    int variant = atoi(argv[2]);
    std::string inhex = argc >= 4 ? argv[3] : CANON;
    auto in = unhex(inhex);
    unsigned char out[32];
    cn_slow_hash(in.data(), in.size(), (char *)out, variant, 0, 0);
    printf("%s\n", tohex(out, 32).c_str());
    return 0;
  }

  if (argc < 2) { fprintf(stderr, "usage: cnperf <out.json> [--variant N] [--duration S] [--warmup S] [--input hex]\n"); return 2; }
  const char *outPath = argv[1];
  int variant = 0;
  double duration = 10.0, warmup = 2.0;
  std::string inhex = CANON;
  for (int i = 2; i < argc; i++) {
    if (!std::strcmp(argv[i], "--variant") && i + 1 < argc) variant = atoi(argv[++i]);
    else if (!std::strcmp(argv[i], "--duration") && i + 1 < argc) duration = atof(argv[++i]);
    else if (!std::strcmp(argv[i], "--warmup") && i + 1 < argc) warmup = atof(argv[++i]);
    else if (!std::strcmp(argv[i], "--input") && i + 1 < argc) inhex = argv[++i];
  }

  auto in = unhex(inhex);
  char h[32];

  double wend = now_s() + warmup;
  do { cn_slow_hash(in.data(), in.size(), h, variant, 0, 0); } while (now_s() < wend);

  std::vector<double> samples;
  long total = 0;
  double mstart = now_s(), mend = mstart + duration, bstart = mstart;
  long bcount = 0;
  while (now_s() < mend) {
    cn_slow_hash(in.data(), in.size(), h, variant, 0, 0);
    total++; bcount++;
    double be = now_s() - bstart;
    if (be >= 1.0) { samples.push_back((double)bcount / be); bcount = 0; bstart = now_s(); }
  }
  double elapsed = now_s() - mstart;
  double hps = elapsed > 0 ? (double)total / elapsed : 0.0;

  FILE *f = fopen(outPath, "w");
  if (!f) { fprintf(stderr, "[cnperf] cannot open %s\n", outPath); return 1; }
  fprintf(f, "{\n  \"hashes_per_second\": %.6f,\n  \"wall_clock_seconds\": %.6f,\n  \"threads\": 1,\n",
          hps, elapsed);
  fprintf(f, "  \"duration_seconds\": %.6f,\n  \"warmup_seconds\": %.6f,\n  \"total_hashes\": %ld,\n",
          duration, warmup, total);
  fprintf(f, "  \"samples\": [");
  for (size_t i = 0; i < samples.size(); i++) fprintf(f, "%s%.6f", i ? ", " : "", samples[i]);
  fprintf(f, "]\n}\n");
  fclose(f);
  fprintf(stderr, "[cnperf] variant=%d H/s=%.4f total=%ld elapsed=%.2fs\n", variant, hps, total, elapsed);
  return 0;
}
