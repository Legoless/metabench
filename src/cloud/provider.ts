import type { MachineClass } from "../benchmarks/manifest.js";

// A cloud provider supplies a Linux VM with a rootful Docker daemon. Metabench
// on that VM builds the benchmark image. The provider does not publish or run
// the image itself: Room A/B need a local daemon, bind mounts, and an internal
// network, which a container-job service does not provide.
export interface CloudMachine {
  id: string;
  name: string;
  host: string;
  user: string;
  identityFile: string;
}

export interface CloudProvider {
  readonly name: string;
  // Create the per-run tag and firewall before any Droplet exists, so SSH is
  // never open to the world by the time cloud-init finishes.
  open(input: { runId: string; sshCidr: string }): Promise<void>;
  create(input: { runId: string; benchmark: string; class: MachineClass }): Promise<CloudMachine>;
  // Delete every machine tagged for this run, then the firewall and tag.
  // Idempotent: a missing droplet or tag is success. Used after the fleet
  // finishes and by `cloud destroy` when the coordinator died first.
  destroyRun(runId: string): Promise<void>;
  list(runId: string): Promise<CloudMachine[]>;
}
