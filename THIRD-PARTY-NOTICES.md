# Third-Party Notices

Metabench itself is licensed under the [MIT License](LICENSE). Some benchmark
suites under `benchmarks/` bundle small excerpts of third-party open-source
projects — used as reference solutions or as the starting workspace / task
input for a benchmark. Those excerpts remain under their original licenses,
reproduced below with the required attribution.

The runtime dependencies in `package.json` (chalk, commander, execa, zod,
typescript, @types/node) are installed from npm under their own MIT / Apache-2.0
licenses and are not vendored into this repository.

---

## mattn/anko — MIT

- **Used in:** `benchmarks/deepswe/anko-default-function-arguments/reference/go/solution/`
  (`core/core.go`, `parser/lexer.go`, `parser/default_args.go`)
- **Source:** https://github.com/mattn/anko

```
The MIT License (MIT)

Copyright (c) 2014-2018 Yasuhiro Matsumoto, http://mattn.kaoriya.net <mattn.jp@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN
AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

---

## EddieHubCommunity/EddieBotUI — MIT

- **Used in:** `benchmarks/github/eddiebotui-readme-typo/reference/text/solution/README.md`
  (upstream README, plus the GitHub issue text captured in the benchmark's
  `prompt_source` snapshot)
- **Source:** https://github.com/EddieHubCommunity/EddieBotUI

```
MIT License

Copyright (c) 2020 EddieJaoudeCommunity

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## astropy/astropy — BSD 3-Clause

- **Used in:** `benchmarks/terminal-bench/swe-bench-astropy-separability/reference/python/solution/astropy/modeling/separable.py`
  (the in-file `# Licensed under a 3-clause BSD style license` header is
  preserved). Task adapted from Terminal-Bench `swe-bench-astropy-1`.
- **Source:** https://github.com/astropy/astropy

```
Copyright (c) 2011-2026, Astropy Developers

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

- Redistributions of source code must retain the above copyright notice, this
  list of conditions and the following disclaimer.
- Redistributions in binary form must reproduce the above copyright notice,
  this list of conditions and the following disclaimer in the documentation
  and/or other materials provided with the distribution.
- Neither the name of the Astropy Team nor the names of its contributors may be
  used to endorse or promote products derived from this software without
  specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR
ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON
ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

---

## Wellinator/tyracraft — Apache License 2.0

- **Used in:** `benchmarks/github/tyracraft-readme-grammar/reference/text/solution/README.md`
  (upstream README, plus the GitHub issue text captured in the benchmark's
  `prompt_source` snapshot)
- **Source:** https://github.com/Wellinator/tyracraft
- **Copyright:** © Wellinator and the TyraCraft contributors

This file is licensed under the Apache License, Version 2.0. You may obtain a
copy of the full license text at:

    https://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software distributed
under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR
CONDITIONS OF ANY KIND, either express or implied. See the License for the
specific language governing permissions and limitations under the License.
