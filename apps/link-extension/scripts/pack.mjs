// Zip the extension for the Chrome Web Store / Edge Add-ons upload. Publishing itself needs a store developer account and review, which this repository cannot do.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
mkdirSync("dist", { recursive: true });
execFileSync("zip", ["-r", "dist/kazini-link-extension.zip", "manifest.json", "src", "icons"], { stdio: "inherit" });
