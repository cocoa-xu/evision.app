import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const srcPkg = path.join(root, "node_modules", "unkernel");
const srcDist = path.join(srcPkg, "dist");
const dstBase = path.join(root, "public", "unkernel");
const dstDist = path.join(dstBase, "dist");

if (!fs.existsSync(srcDist)) {
  console.error("Missing node_modules/unkernel/dist. Run `npm install` first.");
  process.exit(1);
}

fs.rmSync(dstBase, { recursive: true, force: true });
fs.mkdirSync(dstDist, { recursive: true });
fs.cpSync(srcDist, dstDist, { recursive: true });

for (const meta of ["LICENSE", "LICENSE-MIT", "THIRD-PARTY.md", "package.json"]) {
  const from = path.join(srcPkg, meta);
  if (fs.existsSync(from)) {
    fs.copyFileSync(from, path.join(dstBase, meta));
  }
}

console.log("Prepared public/unkernel/dist for Cloudflare Pages.");
