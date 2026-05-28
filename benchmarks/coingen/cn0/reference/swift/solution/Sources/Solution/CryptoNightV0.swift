// M0 fake reference. NOT a real cn/0 implementation.
//
// The echo adapter copies this file into the agent's workspace to demonstrate
// the workspace-mutation pipeline end-to-end. It will fail parity tests
// (because it's not actually cn/0), which is what M0 expects — the goal is to
// verify the framework runs the loop and reports the result correctly.
//
// M2 will introduce a real reference perf package that uses MiningKit; this
// echo-target stays as a fast deterministic stub that produces non-zero output.

import Foundation
import Crypto

public enum CryptoNightV0 {
    public static func hash(_ input: [UInt8]) -> [UInt8] {
        let first = SHA256.hash(data: input)
        let second = SHA256.hash(data: Array(first))
        return Array(second)
    }
}
