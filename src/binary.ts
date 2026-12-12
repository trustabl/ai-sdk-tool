// Resolves the Trustabl scanner binary for the host platform.
//
// This package ships no binary. It downloads the newest analyzer release (or
// the one TRUSTABL_VERSION pins), verifies it against that release's
// checksums.txt, and caches it by version. The
// approach is a port of the Claude plugin's launcher, which is proven on macOS,
// Linux and Windows; see scripts/trustabl-mcp.js in trustabl/claude-plugin.

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { inflateRawSync } from "node:zlib";
import { promisify } from "node:util";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const execFileAsync = promisify(execFile);

const REPO = "trustabl/agent-reliability-analyzer";

/** The engine release this package uses.
 *
 *  This is deliberately NOT the package version: the engine ships from its own
 *  repository. By default it is the newest published analyzer release, resolved
 *  at run time; set TRUSTABL_VERSION (for example 0.1.19) to pin an exact one.
 *  Holds the requested value ("latest" or the pin) until resolveBinary() has
 *  run, then the exact version in use (an ES module live binding). */
export let ENGINE_VERSION: string =
  process.env.TRUSTABL_VERSION?.trim().replace(/^v/, "") || "latest";

/** Extracts the tag from a GitHub release URL such as
 *  https://github.com/<owner>/<repo>/releases/tag/v0.1.19, the redirect target
 *  of /releases/latest. Returns null for any other URL. */
export function tagFromReleaseUrl(url: string): string | null {
  const m = url.match(/\/releases\/tag\/([^/?#]+)/);
  return m ? decodeURIComponent(m[1]!) : null;
}

/** Returns the tag of the newest published release (for example "v0.1.19").
 *  Reads the redirect GitHub serves at /releases/latest, which is not subject
 *  to the REST API rate limit, and falls back to the REST API. Both exclude
 *  pre-releases and drafts. */
export async function resolveLatestTag(
  webBase = "https://github.com",
  apiBase = "https://api.github.com",
  repo = REPO,
): Promise<string> {
  const errors: string[] = [];
  try {
    const res = await fetch(`${webBase}/${repo}/releases/latest`, {
      method: "HEAD",
      redirect: "manual",
    });
    const location = res.headers.get("location");
    const tag = location ? tagFromReleaseUrl(location) : null;
    if (tag) return tag;
    errors.push(`no release redirect (status ${res.status})`);
  } catch (e) {
    errors.push((e as Error).message);
  }
  try {
    const res = await fetch(`${apiBase}/repos/${repo}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (res.ok) {
      const body = (await res.json()) as { tag_name?: unknown };
      if (typeof body.tag_name === "string" && body.tag_name) return body.tag_name;
      errors.push("API response had no tag_name");
    } else {
      errors.push(`API status ${res.status}`);
    }
  } catch (e) {
    errors.push((e as Error).message);
  }
  throw new Error(`Could not resolve the latest ${repo} release (${errors.join("; ")}).`);
}

interface Target {
  goos: string;
  goarch: string;
  ext: "zip" | "tar.gz";
}

function target(): Target | null {
  const goos = ({ darwin: "darwin", linux: "linux", win32: "windows" } as const)[
    os.platform() as "darwin" | "linux" | "win32"
  ];
  let goarch = ({ x64: "amd64", arm64: "arm64" } as const)[
    os.arch() as "x64" | "arm64"
  ];
  if (!goos || !goarch) return null;
  // There is no windows/arm64 asset; .goreleaser.yaml ignores that pair on
  // purpose. Windows on ARM runs x64 under emulation, so amd64 is the right
  // answer rather than a missing one.
  if (goos === "windows" && goarch === "arm64") goarch = "amd64";
  return { goos, goarch, ext: goos === "windows" ? "zip" : "tar.gz" };
}

function cacheBase(): string {
  return (
    process.env.TRUSTABL_CACHE_DIR ??
    path.join(os.homedir(), ".cache", "trustabl-ai-sdk")
  );
}

/** The highest version already cached with its binary present, or null. */
function newestCached(name: string): string | null {
  let dirs: string[];
  try {
    dirs = fs.readdirSync(cacheBase());
  } catch {
    return null;
  }
  const parse = (s: string) => s.split(".").map((n) => parseInt(n, 10) || 0);
  const found = dirs
    .filter((d) => /^\d+\.\d+\.\d+$/.test(d) && fs.existsSync(path.join(cacheBase(), d, name)))
    .sort((a, b) => {
      const pa = parse(a);
      const pb = parse(b);
      for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pb[i]! - pa[i]!;
      return 0;
    });
  return found[0] ?? null;
}

let resolved: string | undefined;

/** The exact engine version to use, without a leading "v". "latest" is
 *  resolved once per process; offline, it falls back to the newest cached
 *  copy. */
async function resolveVersion(name: string): Promise<string> {
  if (resolved) return resolved;
  if (ENGINE_VERSION !== "latest") return (resolved = ENGINE_VERSION);
  try {
    resolved = (await resolveLatestTag()).replace(/^v/, "");
  } catch (e) {
    const cached = newestCached(name);
    if (!cached) {
      throw new Error(
        `${(e as Error).message} Set TRUSTABL_VERSION to an exact release, or TRUSTABL_BIN to a local binary.`,
      );
    }
    resolved = cached;
  }
  return resolved;
}

async function get(url: string): Promise<Buffer> {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

// Extract one member from a zip buffer using only zlib. Deflate and stored are
// the only methods Go's archive/zip writes, which is what builds our assets.
function unzipMember(buf: Buffer, wantName: string): Buffer | null {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 22 - 65536; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    if (path.basename(name) === wantName) {
      if (buf.readUInt32LE(localOff) !== 0x04034b50) return null;
      const start =
        localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
      const raw = buf.subarray(start, start + compSize);
      return method === 0 ? raw : inflateRawSync(raw);
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

async function onPath(): Promise<string | null> {
  const probe = os.platform() === "win32" ? "where" : "which";
  try {
    const { stdout } = await execFileAsync(probe, ["trustabl"]);
    return stdout.split("\n")[0]!.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Returns a path to a Trustabl binary, downloading and verifying the newest
 * release (or the one TRUSTABL_VERSION pins) if it is not already cached.
 *
 * Set TRUSTABL_BIN to use an existing binary and skip the download entirely —
 * the escape hatch for air-gapped environments and for testing against a build
 * that is not released.
 */
export async function resolveBinary(): Promise<string> {
  if (process.env.TRUSTABL_BIN) return process.env.TRUSTABL_BIN;

  const name = os.platform() === "win32" ? "trustabl.exe" : "trustabl";
  const version = await resolveVersion(name);
  ENGINE_VERSION = version;
  const dir = path.join(cacheBase(), version);
  const bin = path.join(dir, name);
  if (fs.existsSync(bin)) return bin;

  const t = target();
  if (!t) {
    const fallback = await onPath();
    if (fallback) return fallback;
    throw new Error(
      `Trustabl does not publish a build for ${os.platform()}/${os.arch()}. ` +
        `Install it yourself and set TRUSTABL_BIN, or see https://github.com/${REPO}/releases`,
    );
  }

  const asset = `trustabl_${version}_${t.goos}_${t.goarch}.${t.ext}`;
  const base = `https://github.com/${REPO}/releases/download/v${version}`;
  const [blob, sums] = await Promise.all([
    get(`${base}/${asset}`),
    get(`${base}/checksums.txt`),
  ]);

  // Verify before anything is written to disk or executed.
  const want = sums
    .toString("utf8")
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .find((p) => p[1] === asset || p[1] === `*${asset}`);
  const got = createHash("sha256").update(blob).digest("hex");
  if (!want || want[0] !== got) {
    throw new Error(
      `Checksum verification failed for ${asset}. Expected ${want?.[0] ?? "(absent from checksums.txt)"}, got ${got}.`,
    );
  }

  fs.mkdirSync(dir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trustabl-"));
  try {
    let data: Buffer | null;
    if (t.ext === "zip") {
      // Read the zip here rather than shelling out: `tar` on PATH may be GNU
      // tar from Git Bash, which does not handle zips, and which one wins is
      // not ours to decide.
      data = unzipMember(blob, name);
    } else {
      const archive = path.join(tmp, asset);
      fs.writeFileSync(archive, blob);
      await execFileAsync("tar", ["-xf", archive, "-C", tmp]);
      const found = fs.readdirSync(tmp).find((f) => f === name);
      data = found ? fs.readFileSync(path.join(tmp, found)) : null;
    }
    if (!data) throw new Error(`Could not find ${name} inside ${asset}.`);

    // Stage beside the target so the rename is atomic on the same volume,
    // which stops a concurrent caller seeing a half-written file.
    const stage = `${bin}.staging.${process.pid}`;
    fs.writeFileSync(stage, data);
    if (os.platform() !== "win32") fs.chmodSync(stage, 0o755);
    fs.renameSync(stage, bin);
    return bin;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
