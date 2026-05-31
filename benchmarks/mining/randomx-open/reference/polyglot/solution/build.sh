#!/usr/bin/env bash
# Echo-target stub for mining/randomx-open. NOT a real RandomX implementation —
# it emits 32 zero bytes per input (fails parity by design) but DOES flush per
# line, so it positively smoke-tests both the correctness harness (run.py) and
# the frozen perf driver (perf.py). The echo adapter copies this file into the
# workspace to exercise the build -> solve -> harness pipeline without an agent.
set -euo pipefail

cat > solve.c <<'EOF'
#include <stdio.h>
#include <string.h>
int main(int argc, char **argv){
    setvbuf(stdout, NULL, _IONBF, 0);
    if (argc >= 3 && !strcmp(argv[1],"hash")){
        char line[8192];
        while (fgets(line,sizeof line,stdin)){
            for (int i=0;i<32;i++) printf("00");
            printf("\n");
            fflush(stdout);            /* REQUIRED: pipe is block-buffered */
        }
        return 0;
    }
    fprintf(stderr, "usage: solve hash <key_hex>\n");
    return 2;
}
EOF

cc -O2 -o solve solve.c
