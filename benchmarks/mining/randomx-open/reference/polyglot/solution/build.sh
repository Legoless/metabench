#!/usr/bin/env bash
# Echo-target stub for mining/randomx-open. NOT a real RandomX implementation —
# it emits 32 zero bytes per input (fails parity by design) and a trivial bench
# JSON. The echo adapter copies this file into the workspace to exercise the
# build -> solve -> harness pipeline end-to-end without paying for an agent run.
set -euo pipefail

cat > solve.c <<'EOF'
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <time.h>
static double now(void){ struct timespec t; clock_gettime(CLOCK_MONOTONIC,&t); return t.tv_sec + t.tv_nsec/1e9; }
int main(int argc, char **argv){
    if (argc >= 3 && !strcmp(argv[1],"hash")){
        char line[8192];
        while (fgets(line,sizeof line,stdin)){
            if (line[0]=='\n' || line[0]=='\0') continue;
            for (int i=0;i<32;i++) printf("00");
            printf("\n");
        }
        return 0;
    }
    if (argc >= 6 && !strcmp(argv[1],"bench")){
        double warm = atof(argv[4]), dur = atof(argv[5]);
        double s = now(); long n = 0; volatile unsigned long acc = 0;
        while (now()-s < dur){ for (int k=0;k<100000;k++) acc += k; n++; }
        double el = now()-s, hps = el>0 ? n/el : 0;
        printf("{\"hashes_per_second\": %.6f, \"wall_clock_seconds\": %.6f, \"threads\": 1, "
               "\"duration_seconds\": %.1f, \"warmup_seconds\": %.1f, \"total_hashes\": %ld, \"samples\": []}\n",
               hps, el, dur, warm, n);
        return 0;
    }
    fprintf(stderr, "usage: solve hash <key_hex> | solve bench <key> <input> <warmup> <duration>\n");
    return 2;
}
EOF

cc -O2 -o solve solve.c
