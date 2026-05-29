// Echo-target fake reference. NOT a real RandomX implementation.
//
// The echo adapter copies this file into the agent's workspace to exercise the
// workspace-mutation + build + test + perf pipeline end-to-end without paying
// for an agent run. It is self-contained (swift-crypto only — no MiningKit) so
// it compiles inside the agent's workspace package. It deliberately FAILS the
// parity vectors (it is not RandomX); the point is to prove the framework runs
// the loop and reports results correctly, and to produce non-zero perf output.

import Foundation
import Crypto

public enum RandomX {
    public final class Cache {
        public let key: [UInt8]
        public init(key: [UInt8]) {
            self.key = key
        }
    }

    public static func hash(input: [UInt8], cache: Cache) -> [UInt8] {
        var data = cache.key
        data.append(contentsOf: input)
        let first = SHA256.hash(data: data)
        let second = SHA256.hash(data: Array(first))
        return Array(second)
    }
}
