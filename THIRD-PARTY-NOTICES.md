# Third-Party Notices

Metabench itself is licensed under the [MIT License](LICENSE). The third-party
benchmark materials listed below retain their upstream licenses; Metabench's
license does not replace them. Exact upstream revisions are recorded so the
shipped material can be audited without relying on a moving branch. The final
section records provenance for project-owned generated assets.

Full license texts are stored under [`third_party/licenses/`](third_party/licenses/).
Dependencies installed from npm are not vendored into this repository and retain
the licenses published with their packages.

## mattn/anko — MIT

- **Used in:** the pinned workspace and base implementation for
  `benchmarks/deepswe/anko-default-function-arguments/`, including the Anko code
  carried in its reference solution.
- **Source:** [`mattn/anko` at `9d2d84bb1564e9513287998c56ccf16c01c19008`](https://github.com/mattn/anko/tree/9d2d84bb1564e9513287998c56ccf16c01c19008)
- **License:** [MIT](third_party/licenses/anko-MIT.txt)

The DeepSWE changes layered onto these files are identified separately below.

## DataCurve DeepSWE task — Apache License 2.0

- **Used in:** the task text and reference implementation for
  `benchmarks/deepswe/anko-default-function-arguments/`.
- **Source:** [`datacurve-ai/deep-swe` task snapshot at `6db64a40f3318d8659238ff34a8cc4b491c49205`](https://github.com/datacurve-ai/deep-swe/tree/6db64a40f3318d8659238ff34a8cc4b491c49205/tasks/anko-default-function-arguments)
- **License:** [Apache License 2.0](third_party/licenses/Apache-2.0.txt)

The task files first appeared in upstream commit
[`150ef9af9c60b3e88934cdf100019bb92ac8e860`](https://github.com/datacurve-ai/deep-swe/commit/150ef9af9c60b3e88934cdf100019bb92ac8e860)
and received the Harbor name `datacurve/anko-default-function-arguments` in
[`c33fa70e68d11d85f9e58abcd5d78643705e916e`](https://github.com/datacurve-ai/deep-swe/commit/c33fa70e68d11d85f9e58abcd5d78643705e916e).
Both snapshots predate the repository's Apache-2.0 license, added in
[`f2975d3457b8add60d4ee6e8a65ad3aaffe86fd2`](https://github.com/datacurve-ai/deep-swe/commit/f2975d3457b8add60d4ee6e8a65ad3aaffe86fd2).
The licensed snapshot retains the same substantive prompt plus an appended
branch/commit instruction, and its solution patch is byte-identical. Metabench
adapted the prompt to its benchmark contract, and the reference source files
carry modification notices. The pinned upstream snapshot has no `NOTICE` file.

## EddieHubCommunity/EddieBotUI — MIT

- **Used in:**
  `benchmarks/github/eddiebotui-readme-typo/reference/text/solution/README.md`.
- **Source:** [`EddieHubCommunity/EddieBotUI` at `5e89e9a9955f1408766785903f20905044387b0a`](https://github.com/EddieHubCommunity/EddieBotUI/tree/5e89e9a9955f1408766785903f20905044387b0a)
- **Issue provenance:** [`EddieBotUI#18`](https://github.com/EddieHubCommunity/EddieBotUI/issues/18),
  stored locally with content digest
  `0ed008cfe28469dc4f8cb8e59cc378f6def7e0bb75cf72a271ad7a66336a4059`.
- **License:** [MIT](third_party/licenses/eddiebotui-MIT.txt)

## astropy/astropy — BSD 3-Clause

- **Used in:** the pinned workspace and
  `benchmarks/terminal-bench/swe-bench-astropy-separability/reference/python/solution/astropy/modeling/separable.py`.
- **Starting source:** [`astropy/astropy` at `d16bfe05a744909de4b27f5875fe0d4ed41ce607`](https://github.com/astropy/astropy/tree/d16bfe05a744909de4b27f5875fe0d4ed41ce607)
- **Reference fix:** [`astropy/astropy` at `738068e5d397490e4b1565b026a95301dc1cddec`](https://github.com/astropy/astropy/commit/738068e5d397490e4b1565b026a95301dc1cddec)
- **License:** [BSD 3-Clause](third_party/licenses/astropy-BSD-3-Clause.txt)

The upstream file's license header is preserved in the reference solution.

## Terminal-Bench task — Apache License 2.0

- **Used in:** the adapted task text for
  `benchmarks/terminal-bench/swe-bench-astropy-separability/`.
- **Source:** [`harbor-framework/terminal-bench` task `swe-bench-astropy-1` at `3e450dc75f2fbd6be473bf5fcb391b2d9d5af6e7`](https://github.com/harbor-framework/terminal-bench/tree/3e450dc75f2fbd6be473bf5fcb391b2d9d5af6e7/tasks/swe-bench-astropy-1)
- **Task-author metadata:** TheMikeMerrill, added in
  [`f08b425e2e355f4a5034de104cec1b6224af56b1`](https://github.com/harbor-framework/terminal-bench/commit/f08b425e2e355f4a5034de104cec1b6224af56b1).
- **Problem origin:** [`astropy/astropy#12906`](https://github.com/astropy/astropy/issues/12906),
  opened by Cadair.
- **License:** [Apache License 2.0](third_party/licenses/Apache-2.0.txt)

Metabench adapted the prompt to its benchmark contract. The pinned upstream
revision has no `NOTICE` file.

## SWE-bench — MIT

- **Used in:** the Terminal-Bench-derived task above, which reproduces the
  problem statement, base commit, and patch of SWE-bench Verified instance
  `astropy__astropy-12907`.
- **Dataset revision:** [`SWE-bench/SWE-bench_Verified` at `91aa3ed51b709be6457e12d00300a6a596d4c6a3`](https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified/tree/91aa3ed51b709be6457e12d00300a6a596d4c6a3)
- **License source:** [`SWE-bench/SWE-bench` at `f7bbbb2ccdf479001d6467c9e34af59e44a840f9`](https://github.com/SWE-bench/SWE-bench/blob/f7bbbb2ccdf479001d6467c9e34af59e44a840f9/LICENSE)
- **License:** [MIT](third_party/licenses/swe-bench-MIT.txt)

## Wellinator/tyracraft — Apache License 2.0

- **Used in:**
  `benchmarks/github/tyracraft-readme-grammar/reference/text/solution/README.md`.
- **Source:** [`Wellinator/tyracraft` at `04cc36fc9304f92dde55199a86e4b1a6bdab9bc9`](https://github.com/Wellinator/tyracraft/tree/04cc36fc9304f92dde55199a86e4b1a6bdab9bc9)
- **Issue provenance:** [`Wellinator/tyracraft#13`](https://github.com/Wellinator/tyracraft/issues/13),
  stored locally with content digest
  `6c64a6747d53dae4eb0df26d6c42c0b47841ce97427829fe32f67ab65bf96b72`.
- **License:** [Apache License 2.0](third_party/licenses/Apache-2.0.txt)

The reference README carries a prominent notice for Metabench's grammar fix.
The judge ignores only that notice while comparing the expected edit. The pinned
upstream revision has no `NOTICE` file.

## XMRig CryptoNight vectors — GPL-3.0-or-later

- **Used in:** `benchmarks/coingen/cn0/judge/fixtures.json` and
  `benchmarks/coingen/cn1/judge/fixtures.json`. Their prompts cite the pinned
  XMRig sources below.
- **Source:** [`xmrig/xmrig` at `6e4a5a6d94b33d6ed93890126c699b62f9553f50`](https://github.com/xmrig/xmrig/tree/6e4a5a6d94b33d6ed93890126c699b62f9553f50)
- **Vector header:** [`src/crypto/cn/CryptoNight_test.h`](https://github.com/xmrig/xmrig/blob/6e4a5a6d94b33d6ed93890126c699b62f9553f50/src/crypto/cn/CryptoNight_test.h)
- **License:** [GNU GPL version 3 or later](third_party/licenses/xmrig-GPL-3.0.txt)

Each fixture set contains XMRig's canonical vector plus 50 generated parity
cases from that pinned implementation, including a regeneration of the
canonical input. All 102 recorded hashes were verified byte-for-byte with the
pinned XMRig runner. The upstream vector header contains these notices:

```text
Copyright 2010      Jeff Garzik <jgarzik@pobox.com>
Copyright 2012-2014 pooler      <pooler@litecoinpool.org>
Copyright 2014      Lucas Jones <https://github.com/lucasjones>
Copyright 2014-2016 Wolf9466    <https://github.com/OhGodAPet>
Copyright 2016      Jay D Dee   <jayddee246@gmail.com>
Copyright 2017-2018 XMR-Stak    <https://github.com/fireice-uk>, <https://github.com/psychocrypt>
Copyright 2018      Lee Clagett <https://github.com/vtnerd>
Copyright 2018-2020 SChernykh   <https://github.com/SChernykh>
Copyright 2016-2020 XMRig       <https://github.com/xmrig>, <support@xmrig.com>
```

The GPL notice applies to the XMRig-derived material identified here, not to
unrelated components of the Metabench aggregate.

## tevador/RandomX — BSD 3-Clause

- **Used in:** `benchmarks/mining/randomx/judge/fixtures.json` and the benchmark
  prompt's pinned specification, source, and vector references.
- **Source:** [`tevador/RandomX` v1.2.1 at `102f8acf90a7649ada410de5499a7ec62e49e1da`](https://github.com/tevador/RandomX/tree/102f8acf90a7649ada410de5499a7ec62e49e1da)
- **License:** [BSD 3-Clause](third_party/licenses/randomx-BSD-3-Clause.txt)

Four fixture hashes are canonical upstream cases. Six use additional
Metabench inputs; all ten hashes were independently verified with the official
v1.2.1 light-mode library at the pinned commit.

## Project-owned generated map assets

The five PNG maps under
`benchmarks/kingdomslashers/pathways/workspace/maps/` are not third-party assets.
They were generated by Dal Rupnik using OpenAI GPT Image 2 and are distributed
with Metabench under the MIT License to the extent any licensable rights apply.
Their private source revision and exact Git blob identifiers are recorded in
the benchmark workspace's
[`README.md`](benchmarks/kingdomslashers/pathways/workspace/README.md).
