// Minimal shims so Monero's CryptoNight crypto files link standalone (no full
// Monero build). CryptoNight (cn/0, cn/1) never uses the RandomX shared state, so
// the rx hooks are no-ops — matching upstream, where rx_slow_hash_allocate_state
// is itself empty.
#include <stddef.h>

void *memwipe(void *ptr, size_t n) {
  volatile unsigned char *p = (volatile unsigned char *)ptr;
  while (n--) *p++ = 0;
  return ptr;
}

void rx_slow_hash_allocate_state(void) {}
void rx_slow_hash_free_state(void) {}
