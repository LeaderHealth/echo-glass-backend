#!/usr/bin/env node
/**
 * Builds the server's photo work (apps/api/photos, Rust) as WebAssembly:
 *   apps/api/assets/photos.wasm                      what apps/api/src/lib/photos.ts loads
 *   apps/api/assets/licenses/photos-wasm-crates.txt  the Rust crates in it, and their licenses
 * Both are kept in the repository, so nothing else needs Rust to run, test or build the server. CI
 * builds them again and checks they're the same files (npm run build:photos -- --check).
 *
 * Built in Docker, in one pinned Rust image for linux/amd64 at the same paths every time, so it's
 * the same file whoever builds it: the compiler's output depends on where it ran (its paths go into
 * the file, and remapping them changes how the code is laid out). To update Rust, pull the new image
 * and put its digest here (docker inspect --format '{{index .RepoDigests 0}}' rust:1.x.y), and the
 * same version in apps/api/photos/rust-toolchain.toml.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const IMAGE = "rust:1.87.0@sha256:251cec8da4689d180f124ef00024c2f83f79d9bf984e43c180a598119e326b84";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const crate = join(root, "apps/api/photos");
const wasmOut = join(root, "apps/api/assets/photos.wasm");
const licensesOut = join(root, "apps/api/assets/licenses/photos-wasm-crates.txt");
// The crates' sources, kept outside the container so their license files can be read here.
const registry = join(crate, "target/registry");
mkdirSync(registry, { recursive: true });

const steps = [
  "cargo build --release --locked --target wasm32-unknown-unknown",
  "cargo metadata --format-version 1 --locked --filter-platform wasm32-unknown-unknown > target/docker/metadata.json",
].join(" && ");
execFileSync("docker", ["run", "--rm", "--platform", "linux/amd64", "-v", `${crate}:/photos`, "-v", `${registry}:/usr/local/cargo/registry`, "-w", "/photos", "-e", "CARGO_TARGET_DIR=/photos/target/docker", IMAGE, "sh", "-c", steps], { stdio: "inherit" });
const wasm = readFileSync(join(crate, "target/docker/wasm32-unknown-unknown/release/crewtavo_photos.wasm"));

// Every crate built into it, with its license text.
const metadata = JSON.parse(readFileSync(join(crate, "target/docker/metadata.json"), "utf8"));
const nodes = new Map(metadata.resolve.nodes.map((n) => [n.id, n]));
const used = new Set();
const visit = (id) => {
  if (used.has(id)) return;
  used.add(id);
  for (const dep of nodes.get(id).deps) if (dep.dep_kinds.some((k) => k.kind === null)) visit(dep.pkg);
};
visit(metadata.resolve.root);
const crates = metadata.packages.filter((p) => used.has(p.id) && p.id !== metadata.resolve.root).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
const sections = crates.map((p) => {
  const dir = dirname(p.manifest_path.replace("/usr/local/cargo/registry", registry));
  const texts = readdirSync(dir).filter((f) => /^(licen[cs]e|copying)/i.test(f)).sort().map((f) => readFileSync(join(dir, f), "utf8").trim());
  const text = texts.length ? texts.join("\n\n") : `(No license file in the crate: licensed ${p.license}.)`;
  return `${p.name} ${p.version}\nLicense: ${p.license}\n${p.repository ?? ""}\n\n${text}`;
});
const licenses = `The Rust crates in photos.wasm (apps/api/photos), and their licenses\n\n${sections.join(`\n\n${"-".repeat(80)}\n\n`)}\n`;

if (process.argv.includes("--check")) {
  const same = (file, bytes) => {
    try {
      return Buffer.compare(readFileSync(file), Buffer.from(bytes)) === 0;
    } catch {
      return false;
    }
  };
  if (!same(wasmOut, wasm) || !same(licensesOut, licenses)) {
    console.error("apps/api/assets/photos.wasm or its licenses aren't what apps/api/photos builds. Run npm run build:photos and commit what it writes.");
    process.exit(1);
  }
  console.log("photos.wasm matches its source.");
} else {
  writeFileSync(wasmOut, wasm);
  writeFileSync(licensesOut, licenses);
  console.log(`Wrote apps/api/assets/photos.wasm (${wasm.length} bytes) and its licenses.`);
}
