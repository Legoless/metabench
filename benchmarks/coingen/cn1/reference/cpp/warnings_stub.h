// Shadows Monero's contrib/epee/include/warnings.h (which pulls in Boost) with
// no-op macros, so the CryptoNight crypto files compile without Boost.
#pragma once
#define PUSH_WARNINGS
#define POP_WARNINGS
#define DISABLE_VS_WARNINGS(w)
#define DISABLE_GCC_WARNING(w)
#define DISABLE_CLANG_WARNING(w)
#define DISABLE_GCC_AND_CLANG_WARNING(w)
