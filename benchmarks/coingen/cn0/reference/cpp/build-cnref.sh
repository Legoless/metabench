#!/usr/bin/env bash
# Builds the canonical Monero CryptoNight (cn/0 + cn/1) into /opt/cnref/cnperf,
# portable (soft-AES, -DNO_AES) so it runs on arm64 Linux. Run ONLY in the
# reference image stage. Self-verifies against the committed XMRig vectors and
# fails the build if the hash is wrong.
set -euo pipefail

MONERO_TAG="${MONERO_TAG:-v0.18.3.4}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC=/tmp/monero

git clone --depth 1 --branch "${MONERO_TAG}" --filter=blob:none --sparse \
    https://github.com/monero-project/monero.git "${SRC}"
git -C "${SRC}" sparse-checkout set src/crypto contrib/epee/include

mkdir -p /opt/cnref "${SRC}/stub"
cp "${HERE}/warnings_stub.h" "${SRC}/stub/warnings.h"

cd "${SRC}"
CFILES="
  src/crypto/slow-hash.c src/crypto/hash.c src/crypto/keccak.c src/crypto/oaes_lib.c
  src/crypto/aesb.c src/crypto/blake256.c src/crypto/groestl.c src/crypto/jh.c
  src/crypto/skein.c src/crypto/hash-extra-blake.c src/crypto/hash-extra-groestl.c
  src/crypto/hash-extra-jh.c src/crypto/hash-extra-skein.c src/crypto/CryptonightR_JIT.c
"
gcc -O3 -DNO_AES -I stub -I src/crypto -I contrib/epee/include -c ${CFILES} "${HERE}/compat.c"
g++ -O3 "${HERE}/cnperf.cpp" ./*.o -o /opt/cnref/cnperf -lpthread -lm
rm -rf "${SRC}"

# Self-check against the canonical XMRig test vectors (build fails if wrong).
XIN=0305a0dbd6bf05cf16e503f3a66f78007cbf34144332ecbfc22ed95c8700383b309ace1923a0964b00000008ba939a62724c0d7581fce5761e9d8a0e6a1c3f924fdd8493d1115649c05eb601
/opt/cnref/cnperf verify 0 "${XIN}" 1a3ffbee909b420d91f7be6e5fb56db71b3110d886011e877ee5786afd080100
/opt/cnref/cnperf verify 1 "${XIN}" f22d3d6203d2a08b41d9027278d8bcc983acada9b68e52e3c689692a50e921d9
echo "[build-cnref] cnperf built + verified (cn/0, cn/1)" >&2
