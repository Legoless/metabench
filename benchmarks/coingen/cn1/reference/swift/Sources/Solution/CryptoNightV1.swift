// Reference cn/1 implementation — thin wrapper around MiningKit's
// AlgorithmCoordinator. This is the baseline that the agent's implementation
// is measured against (perf-wise).

import Foundation
import MiningKit

public enum CryptoNightV1 {
    public static func hash(_ input: [UInt8]) -> [UInt8] {
        return AlgorithmCoordinator.hash(data: input, algorithm: Algorithm(.cn1))
    }
}
