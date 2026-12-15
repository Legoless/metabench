# Cloud fleet

Moved from the Cloud fleet section of `AGENTS.md`.

`metabench cloud run` fans a matrix across one Linux VM per benchmark. A
provider only creates and destroys a machine with rootful Docker and Node. That
VM then runs the existing `metabench run`, which builds the benchmark image and
grades it. Image tags are global on a daemon, so each machine runs one
benchmark and walks its harnesses serially. Harness order rotates by shard
index (shard 0 keeps the caller's order) so the fleet does not start every
machine on the same harness.

`resources.class` in the benchmark manifest is `standard` (default when
`resources` is omitted) or `heavy`. `clouds/<provider>.json` maps the class to
a machine size. Heavy is `coingen/cn0`, `coingen/cn1`, `mining/randomx`,
`deepswe/anko-default-function-arguments`, `kingdomslashers/pathways`, and
`terminal-bench/swe-bench-astropy-separability`.

DigitalOcean is the first provider (`--provider digitalocean`). The shipped
`clouds/digitalocean.json` has region, image, project, and sizes only. Account
settings (`context`, `sshKey`, `identityFile`) come from
`.metabench/clouds/digitalocean.json` or `~/.metabench/clouds/digitalocean.json`
(project wins), then from `DIGITALOCEAN_CONTEXT`, `METABENCH_CLOUD_SSH_KEY`,
and `METABENCH_SSH_IDENTITY`. `cloud run --dry-run` prints the plan without
those fields and does not call `doctl`. A real run and `cloud destroy` fail
before any API call when they are still unset. Every `doctl` invocation passes
`--context` from the merged profile.

Workers rsync the checkout instead of cloning it (excluding `.git`,
`node_modules`, and the top-level `dist`, `results`, `benchmarks/personal`, and
`.env`; path-shaped patterns are root-anchored so source directories like
`src/results/` survive), so a private checkout needs no GitHub token on the VM. User-data installs the
toolchain only. `.env` is copied over SSH, mode 0600, after a firewall allows
TCP 22 from the operator's public IPv4 `/32`. Follow-up: that first SSH uses
`StrictHostKeyChecking=accept-new`, so the env file goes to the key the first
connection stored. Pin the droplet host key out of band before the copy. A missing public IP fails before
any machine is created. `cloud destroy <run-id>` deletes that run's droplets,
firewall, and tag. Results are written under `results/cloud/<run-id>/` and
merged with the normal report writer. SIGINT cancels the fleet and deletes its
machines; SIGTERM detaches and preserves them for `cloud fetch` recovery.
A second signal exits immediately, and `cloud destroy` is the explicit cleanup
backstop. Normal completion removes the fleet's resources only once every
possibly started worker has finished and its results were fetched. Failed
collection or an uncertain worker status preserves the run for recovery;
explicit SIGINT cancellation still removes it. Launch attempts are journaled
before the remote start command, so a lost SSH acknowledgment cannot cause a
running measurement to be deleted.

`--judge cloud` (the default) grades on the VM. `--judge local` starts that VM
with `metabench run --skip-judge` and grades the fetched repeats in Docker on
this machine. `metabench grade [results-dir]` grades those saved repeats again
when local grading did not finish. `run --skip-judge` cannot be combined with
`--verify-judge`. Harness files are `<repeat>/output/`. The judge workspace is
`<repeat>/judge/`, next to `judge.json`. Machine size stays on `resources.class`.

`cloud run --bench-repo <path>` rsyncs a second checkout to
`/var/metabench/bench` (skipping build output and artifact stores) and starts
the benchmark run from there (env file still read from the app checkout via
`METABENCH_ENV_FILE`), so discovery matches a local run in that repo: its
`benchmarks/` plus harness profiles in its `.metabench/harnesses/`. Do not use
`METABENCH_HOME` for this — a configured home looks for `<home>/harnesses/` and
never reads the repo's `.metabench/`. With a bench repo, the metabench checkout's own `benchmarks/` and
`docs/` are not synced (discovery comes from the bench repo). Extra
root-anchored rsync excludes for the bench repo go through repeatable
`--bench-exclude <pattern>`; never exclude a cache that pins a sha256 the
upstream may have moved on from. `--bench-setup <cmd>` runs a shell command inside the unit
between the toolchain build and the benchmark run — e.g. building a base image
the task Dockerfile is `FROM`.

If the coordinator dies, the fleet keeps going: the on-VM `metabench run`
enforces the stage timeouts itself, results stay under
`/var/metabench/results`, and machines idle until destroyed. `cloud list`
shows every metabench machine grouped by run; `cloud list <run-id>` also
probes each machine's unit state over SSH. `cloud fetch <run-id>` reattaches:
it discovers the run's machines by tag (fleet.json only supplies display
names), polls still-running units with `--wait <minutes>`, rsyncs finished
shards (idempotent — re-fetching is safe), grades locally with `--judge
local`, and with `--destroy` deletes the run's resources once nothing is
running. Fetch automatically authorizes this machine's current public IPv4 /32
in the run's SSH firewall, retaining existing rules and avoiding duplicates;
`--no-allow-my-ip` opts out. Live SSH connection failures also refresh that
address before retrying. Result downloads are compressed and preserve partial
files across bounded retries. A failed download is recorded as an unknown
shard and prevents destruction. The worker writes its
exit code to `/var/metabench/results/.exit-code` because `systemd-run
--collect` unloads finished units, making them indistinguishable from
never-started ones; fetch uses the marker as the completion signal.
