// Reference RandomX implementation — thin wrapper around MiningKit's
// AlgorithmCoordinator (rx/0, light mode). This is the baseline the agent's
// implementation is measured against (perf-wise) and the source of the parity
// fixtures' ground-truth hashes.
//
// MiningKit memoizes the key-derived cache internally (RandomXCacheStore), so
// repeated hashes with the same key reuse one 256 MiB cache — the perf warmup
// absorbs the one-time derivation, matching the agent's Cache-once API.

import Foundation
import MiningKit

public enum RandomX {
    public final class Cache {
        public let key: [UInt8]
        public init(key: [UInt8]) {
            self.key = key
        }
    }

    public static func hash(input: [UInt8], cache: Cache) -> [UInt8] {
        return AlgorithmCoordinator.hash(data: input, algorithm: Algorithm(.rx0), seed: cache.key)
    }
}
