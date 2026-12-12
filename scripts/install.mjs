#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PLUGIN_NAME = "agy-dsh-troupe";

function parseArgs(argv) {
  const opts = {
    target: path.join(os.homedir(), ".gemini", "config", "plugins", PLUGIN_NAME),
    portableNode: false,
    skipNpmInstall: false,
    skipBuild: false,
    uninstall: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--target") {
      const next = argv[++i];
      if (!next || next.startsWith("-")) {
        console.error("Error: --target requires a valid directory path.");
        process.exit(1);
      }
      opts.target = path.resolve(next);
    } else if (arg === "--portable-node") {
      opts.portableNode = true;
    } else if (arg === "--skip-npm-install") {
      opts.skipNpmInstall = true;
    } else if (arg === "--skip-build") {
      opts.skipBuild = true;
    } else if (arg === "--uninstall") {
      opts.uninstall = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: node scripts/install.mjs [options]

Options:
  --target <dir>      Install directory (default: ~/.gemini/config/plugins/${PLUGIN_NAME})
  --portable-node     Keep "command": "node" in mcp_config.json instead of pinning current node path
  --skip-npm-install  Skip installing production node_modules in target directory
  --skip-build        Skip running build.mjs if dist/ already exists
  --uninstall         Remove the installed plugin directory
  -h, --help          Show this help message`);
      process.exit(0);
    }
  }
  return opts;
}

function validateUninstallTarget(target) {
  const resolved = path.resolve(target);
  const home = path.resolve(os.homedir());
  const pluginsRoot = path.join(home, ".gemini", "config", "plugins");
  const forbidden = new Set([
    path.parse(resolved).root,
    home,
    path.join(home, ".gemini"),
    path.join(home, ".gemini", "config"),
    pluginsRoot,
    REPO_ROOT,
  ]);
  if (forbidden.has(resolved) || REPO_ROOT.startsWith(resolved + path.sep)) {
    throw new Error(`Refusing to uninstall dangerous target path: ${resolved}`);
  }
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to uninstall non-directory or symlink path: ${resolved}`);
  }
  const manifestPath = path.join(resolved, "plugin.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Refusing to remove ${resolved}: missing plugin.json`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest?.name !== PLUGIN_NAME) {
    throw new Error(
      `Refusing to remove ${resolved}: plugin.json name is "${manifest?.name}", expected "${PLUGIN_NAME}"`,
    );
  }
}

function copyEntry(relPath, targetDir) {
  const src = path.join(REPO_ROOT, relPath);
  const dst = path.join(targetDir, relPath);
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true, force: true });
}

function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.uninstall) {
    if (!fs.existsSync(opts.target)) {
      console.log(`Nothing to remove at ${opts.target}`);
      return;
    }
    try {
      validateUninstallTarget(opts.target);
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
    fs.rmSync(opts.target, { recursive: true, force: true });
    console.log(`Removed ${opts.target}`);
    return;
  }

  const distServer = path.join(REPO_ROOT, "dist", "server.mjs");
  const distApp = path.join(REPO_ROOT, "dist", "app.html");
  const needsBuild = !opts.skipBuild || !fs.existsSync(distServer) || !fs.existsSync(distApp);
  if (needsBuild) {
    console.log("Building plugin artifacts...");
    const build = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts", "build.mjs")], {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });
    if (build.status !== 0) {
      process.exit(build.status ?? 1);
    }
  }

  fs.mkdirSync(opts.target, { recursive: true });

  const entries = [
    "plugin.json",
    "mcp_config.json",
    "package.json",
    "package-lock.json",
    "README.md",
    "README.zh-CN.md",
    "CHANGELOG.md",
    "LICENSE",
    "assets",
    "dist",
    "skills",
  ];
  for (const entry of entries) {
    copyEntry(entry, opts.target);
  }

  if (!opts.portableNode) {
    const mcpPath = path.join(opts.target, "mcp_config.json");
    const mcp = JSON.parse(fs.readFileSync(mcpPath, "utf8"));
    if (mcp?.mcpServers?.dsh_acp) {
      mcp.mcpServers.dsh_acp.command = process.execPath;
      fs.writeFileSync(mcpPath, `${JSON.stringify(mcp, null, 2)}\n`, "utf8");
    }
  }

  if (!opts.skipNpmInstall) {
    console.log(`Installing runtime dependencies in ${opts.target}...`);
    const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
    const install = spawnSync(npmBin, ["ci", "--omit=dev", "--ignore-scripts"], {
      cwd: opts.target,
      stdio: "inherit",
    });
    if (install.status !== 0) {
      process.exit(install.status ?? 1);
    }
  }

  console.log(`\nInstalled ${PLUGIN_NAME} to ${opts.target}`);
  console.log("Restart or reload Antigravity Customizations to enable the plugin.");
}

main();
