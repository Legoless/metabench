import { Transform, type TransformCallback } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  chmod,
  lstat,
  readFile,
  readlink,
  readdir,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const REDACTED = "[REDACTED]";
export const MIN_RAW_SECRET_BYTES = 12;

const SENSITIVE_NAME = /(?:api.?key|private.?key|token|secret|password|authorization|credential|(?:^|[_-])key)(?:s|[_-]?value)?$/i;
const SENSITIVE_URL_PARAMETER = /^(?:auth|authentication|sig|signature)$/i;
const NON_SECRET_METADATA_NAME = /^(?:type|token_type|mode|kind|source|provider|scope|account(?:_id)?|client_id|id|expires?(?:_at|_in)?|last_refresh)$/i;
const TRIVIALLY_COMMON_SECRET =
  /^(?:true|false|null|undefined|none|yes|no|on|off|[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)$/i;
export function isSensitiveName(name: string): boolean {
  return SENSITIVE_NAME.test(name);
}

export function credentialBearingUrlValues(value: string): string[] {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return [];
  }

  const components: string[] = [];
  if (url.username) components.push(url.username);
  if (url.password) components.push(url.password);
  for (const [key, entry] of url.searchParams) {
    if (isSensitiveName(key) || SENSITIVE_URL_PARAMETER.test(key)) components.push(entry);
  }
  const fragment = url.hash.slice(1);
  if (fragment.includes("=")) {
    for (const [key, entry] of new URLSearchParams(fragment)) {
      if (isSensitiveName(key) || SENSITIVE_URL_PARAMETER.test(key)) components.push(entry);
    }
  }
  if (components.length === 0) return [];

  const secrets = new Set<string>([value]);
  for (const component of components) {
    if (!component) continue;
    secrets.add(component);
    try {
      secrets.add(decodeURIComponent(component));
    } catch {
      // Malformed percent encoding is still retained verbatim.
    }
  }
  return [...secrets];
}

export function isSafeRawSecret(value: string): boolean {
  const trimmed = value.trim();
  return Buffer.byteLength(value, "utf8") >= MIN_RAW_SECRET_BYTES &&
    trimmed.length > 0 &&
    !TRIVIALLY_COMMON_SECRET.test(trimmed) &&
    !/^(.)\1+$/.test(trimmed);
}

function assertSafeRawSecret(value: string, source: string): void {
  if (isSafeRawSecret(value)) return;
  throw new Error(
    `${source} cannot be safely scrubbed from raw artifacts; use a credential with at least ` +
      `${MIN_RAW_SECRET_BYTES} UTF-8 bytes that is not numeric or trivially common`,
  );
}

export class SecretRegistry {
  private readonly known = new Set<string>();
  private readonly rawKnown = new Set<string>();
  private ordered: string[] = [];
  private rawOrdered: string[] = [];

  constructor(values: Iterable<string | undefined> = []) {
    this.addMany(values);
  }

  add(value: string | undefined, source = "credential value"): void {
    if (!value) return;
    this.addKnown(value);
    assertSafeRawSecret(value, source);
    if (this.rawKnown.has(value)) return;
    this.rawKnown.add(value);
    this.rawOrdered = orderSecrets(this.rawKnown);
  }

  addStructured(value: string | undefined): void {
    if (!value) return;
    this.addKnown(value);
  }

  addMany(values: Iterable<string | undefined>, source = "credential value"): void {
    for (const value of values) this.add(value, source);
  }

  get values(): readonly string[] {
    return this.ordered;
  }

  get rawValues(): readonly string[] {
    return this.rawOrdered;
  }

  get maxLength(): number {
    return this.ordered[0]?.length ?? 0;
  }

  matchAt(text: string, index: number): string | undefined {
    return this.ordered.find((secret) => text.startsWith(secret, index));
  }

  redact(text: string): string {
    return redactWith(text, this.ordered);
  }

  redactRaw(text: string): string {
    return redactWith(text, this.rawOrdered);
  }

  private addKnown(value: string): void {
    if (this.known.has(value)) return;
    this.known.add(value);
    this.ordered = orderSecrets(this.known);
  }

  redactValue<T>(value: T): T {
    if (typeof value === "string") return this.redact(value) as T;
    if (Array.isArray(value)) return value.map((entry) => this.redactValue(entry)) as T;
    if (!value || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[this.redact(key)] = this.redactValue(entry);
    return out as T;
  }

  redactBuffer(input: Buffer): Buffer {
    if (input.length === 0 || this.rawOrdered.length === 0) return input;
    const secrets = this.rawOrdered.map((value) => Buffer.from(value)).filter((secret) => secret.length > 0);
    if (secrets.length === 0) return input;
    const nextPos = secrets.map((secret) => input.indexOf(secret, 0));
    if (nextPos.every((pos) => pos === -1)) return input;
    const replacement = Buffer.from(REDACTED);
    const chunks: Buffer[] = [];
    let plainStart = 0;
    while (plainStart < input.length) {
      let bestIndex = -1;
      let bestLength = 0;
      for (let k = 0; k < secrets.length; k += 1) {
        let pos = nextPos[k]!;
        if (pos !== -1 && pos < plainStart) {
          pos = input.indexOf(secrets[k]!, plainStart);
          nextPos[k] = pos;
        }
        if (pos !== -1 && (bestIndex === -1 || pos < bestIndex)) {
          bestIndex = pos;
          bestLength = secrets[k]!.length;
        }
      }
      if (bestIndex === -1) break;
      if (bestIndex > plainStart) chunks.push(input.subarray(plainStart, bestIndex));
      chunks.push(replacement);
      plainStart = bestIndex + bestLength;
    }
    if (plainStart < input.length) chunks.push(input.subarray(plainStart));
    return Buffer.concat(chunks);
  }
}

function orderSecrets(values: Set<string>): string[] {
  return [...values].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

function redactSpan(
  text: string,
  secrets: readonly string[],
  limit: number,
): { output: string; consumed: number } {
  if (!text || limit <= 0) return { output: "", consumed: 0 };
  if (secrets.length === 0) {
    return { output: limit === text.length ? text : text.slice(0, limit), consumed: limit };
  }
  const nextPos = secrets.map((secret) => (secret.length > 0 ? text.indexOf(secret, 0) : -1));
  if (!nextPos.some((pos) => pos !== -1 && pos < limit)) {
    return { output: limit === text.length ? text : text.slice(0, limit), consumed: limit };
  }
  const parts: string[] = [];
  let plainStart = 0;
  while (plainStart < limit) {
    let bestIndex = -1;
    let bestLength = 0;
    for (let k = 0; k < secrets.length; k += 1) {
      let pos = nextPos[k]!;
      if (pos !== -1 && pos < plainStart) {
        pos = text.indexOf(secrets[k]!, plainStart);
        nextPos[k] = pos;
      }
      if (pos !== -1 && pos < limit && (bestIndex === -1 || pos < bestIndex)) {
        bestIndex = pos;
        bestLength = secrets[k]!.length;
      }
    }
    if (bestIndex === -1) {
      parts.push(text.slice(plainStart, limit));
      plainStart = limit;
      break;
    }
    if (bestIndex > plainStart) parts.push(text.slice(plainStart, bestIndex));
    parts.push(REDACTED);
    plainStart = bestIndex + bestLength;
  }
  return { output: parts.join(""), consumed: plainStart };
}

function redactWith(text: string, secrets: readonly string[]): string {
  return redactSpan(text, secrets, text.length).output;
}

class SecretRedactingTransform extends Transform {
  private readonly decoder = new StringDecoder("utf8");
  private pending = "";

  constructor(private readonly secrets: SecretRegistry) {
    super();
  }

  override _transform(chunk: Buffer | string, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.pending += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    this.emitSafe(false);
    callback();
  }

  override _flush(callback: TransformCallback): void {
    this.pending += this.decoder.end();
    this.emitSafe(true);
    callback();
  }

  private emitSafe(final: boolean): void {
    const maxLength = this.secrets.maxLength;
    if (maxLength === 0) {
      if (this.pending) this.push(this.pending);
      this.pending = "";
      return;
    }
    const limit = final ? this.pending.length : Math.max(0, this.pending.length - maxLength + 1);
    const { output, consumed } = redactSpan(this.pending, this.secrets.values, limit);
    if (output) this.push(output);
    if (consumed > 0) this.pending = this.pending.slice(consumed);
  }
}

export function createSecretRedactingTransform(secrets: SecretRegistry): Transform {
  return new SecretRedactingTransform(secrets);
}

export async function registerCredentialFile(secrets: SecretRegistry, path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error("credential artifact must be a regular file");
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw error;
  }
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw error;
  }
  registerCredentialText(secrets, raw, basename(path));
}

// Registers one version of a credential file's contents, such as a version read
// while the CLI that rewrites the file is still running.
export function registerCredentialText(secrets: SecretRegistry, raw: string, fileName: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A non-JSON auth artifact is itself the credential.
    secrets.add(raw, `credential file ${fileName}`);
    secrets.add(raw.trimEnd(), `credential file ${fileName}`);
    return;
  }
  for (const exact of [raw, raw.trimEnd()]) {
    if (!exact) continue;
    if (isSafeRawSecret(exact)) secrets.add(exact, `credential file ${fileName}`);
    else secrets.addStructured(exact);
  }
  registerCredentialStrings(
    secrets,
    parsed,
    typeof parsed === "string" || Array.isArray(parsed),
  );
}

export function registerSensitiveConfigValues(
  secrets: SecretRegistry,
  value: unknown,
  sensitive = false,
): void {
  if (typeof value === "string") {
    if (sensitive) secrets.add(value, "sensitive harness config value");
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) registerSensitiveConfigValues(secrets, entry, sensitive);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value)) {
    registerSensitiveConfigValues(
      secrets,
      entry,
      isSensitiveName(key) || (sensitive && !NON_SECRET_METADATA_NAME.test(key)),
    );
  }
}

function registerCredentialStrings(
  secrets: SecretRegistry,
  value: unknown,
  sensitive: boolean,
): void {
  if (typeof value === "string") {
    if (sensitive) secrets.add(value, "credential file value");
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) registerCredentialStrings(secrets, entry, sensitive);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value)) {
    registerCredentialStrings(
      secrets,
      entry,
      isSensitiveName(key) || (sensitive && !NON_SECRET_METADATA_NAME.test(key)),
    );
  }
}

export interface SanitizeDirectoryOptions {
  preserveFiles?: readonly string[];
}

export async function sanitizeDirectory(
  root: string,
  secrets: SecretRegistry,
  options: SanitizeDirectoryOptions = {},
): Promise<void> {
  const resolvedRoot = resolve(root);
  const preservedFiles = new Set((options.preserveFiles ?? []).map((path) => resolve(path)));
  const renamedPaths = new Map<string, string>([[resolvedRoot, resolvedRoot]]);
  const symlinks: Array<{ originalPath: string; path: string }> = [];
  await sanitizeDirectoryEntries(
    resolvedRoot,
    resolvedRoot,
    resolvedRoot,
    secrets,
    renamedPaths,
    symlinks,
    preservedFiles,
  );

  for (const link of symlinks) {
    const target = await readlink(link.path);
    const originalTarget = resolve(dirname(link.originalPath), target);
    const renamedTarget = remapPath(originalTarget, renamedPaths);
    const mappedTarget = renamedTarget === undefined
      ? target
      : isAbsolute(target)
        ? renamedTarget
        : relative(dirname(link.path), renamedTarget) || ".";
    const sanitizedTarget = secrets.redactRaw(mappedTarget);
    if (sanitizedTarget !== target) await replaceSymlink(link.path, sanitizedTarget);
  }
}

async function sanitizeDirectoryEntries(
  sanitizedRoot: string,
  root: string,
  originalRoot: string,
  secrets: SecretRegistry,
  renamedPaths: Map<string, string>,
  symlinks: Array<{ originalPath: string; path: string }>,
  preservedFiles: ReadonlySet<string>,
): Promise<void> {
  try {
    const info = await lstat(root);
    if (info.isDirectory()) await ensureOwnerPermissions(root, info.mode, 0o700);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw error;
  }
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw error;
  }
  const usedNames = new Set(entries.map((entry) => entry.name));
  const paths: Array<{ originalPath: string; path: string }> = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const originalPath = join(originalRoot, entry.name);
    const currentPath = join(root, entry.name);
    let name = secrets.redactRaw(entry.name);
    if (name === entry.name) {
      const currentRelativePath = relative(sanitizedRoot, currentPath);
      if (secrets.redactRaw(currentRelativePath) !== currentRelativePath) name = REDACTED;
    }
    if (name !== entry.name) {
      usedNames.delete(entry.name);
      const base = name;
      for (let suffix = 1; usedNames.has(name); suffix += 1) name = `${base}-${suffix}`;
      await rename(currentPath, join(root, name));
      usedNames.add(name);
    }
    const path = join(root, name);
    renamedPaths.set(originalPath, path);
    paths.push({ originalPath, path });
  }

  for (const pathEntry of paths) {
    const { originalPath, path } = pathEntry;
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      if (secrets.rawValues.length > 0) symlinks.push(pathEntry);
      continue;
    }
    if (info.isDirectory()) {
      await sanitizeDirectoryEntries(
        sanitizedRoot,
        path,
        originalPath,
        secrets,
        renamedPaths,
        symlinks,
        preservedFiles,
      );
      continue;
    }
    if (!info.isFile() || secrets.rawValues.length === 0) continue;
    await ensureOwnerPermissions(path, info.mode, 0o600);
    if (preservedFiles.has(resolve(path))) continue;
    const input = await readFile(path);
    const output = secrets.redactBuffer(input);
    if (output !== input) await writeRedacted(path, output);
  }
}

// Judge output is written INSIDE the container, so on Linux it lands owned by
// root and an in-place rewrite fails with EACCES/EPERM — the redaction would
// then be reported as "sanitization failed" and the artifact deleted instead.
// The containing directory is ours (mkdtemp), so replace the file rather than
// writing through it: unlink drops the root-owned inode and the new one is ours.
async function writeRedacted(path: string, output: Buffer): Promise<void> {
  try {
    await writeFile(path, output);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM") throw err;
  }
  await rm(path, { force: true });
  await writeFile(path, output);
}

async function ensureOwnerPermissions(path: string, mode: number, required: number): Promise<void> {
  const current = mode & 0o7777;
  if ((current & required) === required) return;
  try {
    await chmod(path, current | required);
  } catch (err) {
    // Judge output is written INSIDE the container, so on Linux it lands owned
    // by root and we cannot chmod a file we do not own. That is recoverable:
    // the file is still readable, and writeRedacted() replaces it rather than
    // writing through it. Failing here instead deleted the whole artifact.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM") throw err;
  }
}

function remapPath(path: string, renamedPaths: Map<string, string>): string | undefined {
  let match: [string, string] | undefined;
  for (const entry of renamedPaths) {
    if ((path === entry[0] || path.startsWith(`${entry[0]}${sep}`)) && (!match || entry[0].length > match[0].length)) {
      match = entry;
    }
  }
  return match ? join(match[1], relative(match[0], path)) : undefined;
}

async function replaceSymlink(path: string, target: string): Promise<void> {
  let temporaryPath = "";
  for (let suffix = 0; ; suffix += 1) {
    temporaryPath = join(dirname(path), `.metabench-redacted-link-${process.pid}-${suffix}`);
    try {
      await symlink(target, temporaryPath);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  try {
    await rename(temporaryPath, path);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}
