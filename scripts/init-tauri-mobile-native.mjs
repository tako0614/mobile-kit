#!/usr/bin/env bun
import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = parseArgs(process.argv.slice(2));
const appDir = path.resolve(args.appDir ?? process.cwd());
const platform = args.platform;
const appleEnvironment = args.appleEnvironment ?? "development";

if (platform !== "android" && platform !== "ios") {
  console.error("--platform is required and must be android or ios");
  process.exit(2);
}
if (appleEnvironment !== "development" && appleEnvironment !== "production") {
  console.error("--apple-environment must be development or production");
  process.exit(2);
}

const initArgs = ["tauri", platform, "init"];
if (
  platform === "android" &&
  !args.forwarded.includes("--skip-targets-install")
) {
  initArgs.push("--skip-targets-install");
}
initArgs.push(...args.forwarded);

console.log(`==> Generate Tauri ${platform} project`);
const initCode = await run("bunx", initArgs);
if (initCode !== 0) {
  console.error(`Tauri ${platform} init failed with exit code ${initCode}.`);
  process.exit(initCode);
}

console.log(`\n==> Apply product native push wiring (${platform})`);
const applyScript = fileURLToPath(
  new URL("./apply-tauri-mobile-push-native.mjs", import.meta.url),
);
const applyCode = await run("bun", [
  applyScript,
  "--app-dir",
  appDir,
  "--platform",
  platform,
  "--apple-environment",
  appleEnvironment,
]);
if (applyCode !== 0) {
  console.error(
    `Applying ${platform} native push wiring failed with exit code ${applyCode}.`,
  );
  process.exit(applyCode);
}

if (platform === "android") {
  console.log("\n==> Apply Android manifest hardening");
  const manifestScript = fileURLToPath(
    new URL("./apply-tauri-mobile-android-manifest.mjs", import.meta.url),
  );
  const manifestCode = await run("bun", [
    manifestScript,
    "--app-dir",
    appDir,
    "--product",
    requireProductKey(appDir),
  ]);
  if (manifestCode !== 0) {
    console.error(
      `Applying Android manifest hardening failed with exit code ${manifestCode}.`,
    );
    process.exit(manifestCode);
  }
}

syncCheckedInPlatformIcons(appDir, platform);

console.log(`\nTauri ${platform} project generated and integrated.`);

function syncCheckedInPlatformIcons(directory, targetPlatform) {
  if (targetPlatform === "ios") {
    const sourceDir = path.join(directory, "src-tauri/icons/ios");
    const targetDir = path.join(
      directory,
      "src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset",
    );
    if (!existsSync(sourceDir)) return;
    if (!existsSync(targetDir)) {
      console.error(
        `Checked-in iOS icons exist at ${sourceDir}, but generated iconset directory is missing: ${targetDir}`,
      );
      process.exit(1);
    }
    const copiedNames = new Set();
    for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".png")) {
        continue;
      }
      copyFileSync(
        path.join(sourceDir, entry.name),
        path.join(targetDir, entry.name),
      );
      copiedNames.add(entry.name);
    }
    if (copiedNames.size === 0) {
      console.error(
        `No PNG icon files were found in checked-in iOS icon directory: ${sourceDir}`,
      );
      process.exit(1);
    }
    const contentsPath = path.join(targetDir, "Contents.json");
    if (!existsSync(contentsPath)) {
      console.error(
        `Generated iOS AppIcon Contents.json is missing: ${contentsPath}`,
      );
      process.exit(1);
    }
    let contents;
    try {
      contents = JSON.parse(readFileSync(contentsPath, "utf8"));
    } catch (error) {
      console.error(
        `Generated iOS AppIcon Contents.json is invalid JSON (${contentsPath}): ${error.message}`,
      );
      process.exit(1);
    }
    const images = Array.isArray(contents?.images) ? contents.images : [];
    const referencedFilenames = [
      ...new Set(
        images
          .map((image) =>
            typeof image?.filename === "string" ? image.filename.trim() : "",
          )
          .filter(Boolean),
      ),
    ];
    if (referencedFilenames.length === 0) {
      console.error(
        `Generated iOS AppIcon Contents.json declares no icon filenames (${contentsPath}).`,
      );
      process.exit(1);
    }
    const unpopulatedFilenames = referencedFilenames.filter(
      (filename) =>
        !copiedNames.has(filename) || !existsSync(path.join(targetDir, filename)),
    );
    if (unpopulatedFilenames.length > 0) {
      console.error(
        `Generated iOS AppIcon Contents.json references icon files not populated from src-tauri/icons/ios: ${unpopulatedFilenames.join(", ")}`,
      );
      process.exit(1);
    }
    console.log(
      `\n==> Synced ${copiedNames.size} checked-in iOS app icons into src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset`,
    );
    return;
  }

  const sourceDir = path.join(directory, "src-tauri/icons/android");
  const targetResDir = path.join(
    directory,
    "src-tauri/gen/android/app/src/main/res",
  );
  if (!existsSync(sourceDir)) return;
  if (!existsSync(targetResDir)) {
    console.error(
      `Checked-in Android icons exist at ${sourceDir}, but generated Android resource directory is missing: ${targetResDir}`,
    );
    process.exit(1);
  }
  const copiedFiles = copyDirectoryRecursive(sourceDir, targetResDir);
  if (copiedFiles.length === 0) {
    console.error(
      `No Android icon files were found in checked-in icon directory: ${sourceDir}`,
    );
    process.exit(1);
  }
  const missingDestinations = copiedFiles.filter((filePath) => !existsSync(filePath));
  if (missingDestinations.length > 0) {
    console.error(
      `Synced Android icon files are missing at destination: ${missingDestinations.join(", ")}`,
    );
    process.exit(1);
  }
  console.log(
    `\n==> Synced ${copiedFiles.length} checked-in Android app icons into src-tauri/gen/android/app/src/main/res`,
  );
}

function copyDirectoryRecursive(sourceDir, targetDir) {
  const copiedFiles = [];
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const srcPath = path.join(sourceDir, entry.name);
    const dstPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      mkdirSync(dstPath, { recursive: true });
      copiedFiles.push(...copyDirectoryRecursive(srcPath, dstPath));
    } else if (entry.isFile()) {
      mkdirSync(targetDir, { recursive: true });
      copyFileSync(srcPath, dstPath);
      copiedFiles.push(dstPath);
    }
  }
  return copiedFiles;
}

// The manifest hardening needs the product key that names the shell's secure
// store files; src/product.ts is where every shell already declares it.
function requireProductKey(directory) {
  const productPath = path.join(directory, "src/product.ts");
  const match = existsSync(productPath)
    ? // Anchored so `hostCenterProduct:` / `discoveryProduct:` cannot match; those
      // would silently yield another product's secure-store exclusion paths.
      /(?:^|[\s{,])product:\s*"([^"]+)"/m.exec(readFileSync(productPath, "utf8"))
    : undefined;
  if (!match) {
    console.error(`Could not read the product key from ${productPath}`);
    process.exit(1);
  }
  return match[1];
}

function run(command, commandArgs) {
  return new Promise((resolveExit) => {
    const child = spawn(command, commandArgs, {
      cwd: appDir,
      stdio: "inherit",
      env: process.env,
    });
    child.on("close", (code) => resolveExit(code ?? 1));
    child.on("error", (error) => {
      console.error(error);
      resolveExit(1);
    });
  });
}

function parseArgs(argv) {
  const parsed = { forwarded: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      parsed.forwarded.push(...argv.slice(index + 1));
      break;
    }
    if (
      arg === "--platform" ||
      arg === "--app-dir" ||
      arg === "--apple-environment"
    ) {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        console.error(`${arg} requires a value`);
        process.exit(2);
      }
      const key = arg
        .slice(2)
        .replace(/-([a-z])/g, (_, char) => char.toUpperCase());
      parsed[key] = value;
      index += 1;
      continue;
    }
    parsed.forwarded.push(arg);
  }
  return parsed;
}
