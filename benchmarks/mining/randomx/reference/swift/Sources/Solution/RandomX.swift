// Reference RandomX — fair, like-for-like perf baseline.
//
// Builds MiningKit's RandomX cache + VM ONCE in Cache.init (the expensive,
// amortized work), then hash(input:cache:) runs only RandomXVM.calculateHash —
// the same tight per-nonce path MiningKit's mining workers use internally
// (RandomXRuntime.hash -> vm.calculateHash). This mirrors the agent's
// Cache-once semantics, so the perf comparison measures the algorithm, not
// AlgorithmCoordinator's per-call dispatch + per-call VM allocation.
//
// Uses only MiningKit's public API (RandomXCache, RandomXVM, RandomX.Config).
// Light mode: dataset = nil (dataset items computed on the fly from the cache).
// `.monero` is the rx/0 config (AlgorithmCoordinator.randomXConfig(.rx0)).

import Foundation
import MiningKit

public enum RandomX {
    public final class Cache {
        let vm: RandomXVM
        public init(key: [UInt8]) {
            let cache = RandomXCache(seed: key, config: .monero)
            self.vm = RandomXVM(config: .monero, cache: cache, dataset: nil, serializeHashes: false)
        }
    }

    public static func hash(input: [UInt8], cache: Cache) -> [UInt8] {
        return cache.vm.calculateHash(input: input)
    }
}
