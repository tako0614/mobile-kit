#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  findAppleAppInfoPlists,
  readRootApsEnvironmentStrict,
  readRootPlistStringStrict,
  TAKOS_APNS_ENVIRONMENT_PLIST_KEY,
  upsertRootApsEnvironmentStrict,
  upsertRootPlistStringStrict,
} from "./apple-entitlements.mjs";

const args = parseArgs(process.argv.slice(2));
const appDir = path.resolve(args.appDir ?? process.cwd());
const appleEnvironment = args.appleEnvironment;
const platform = args.platform ?? "all";
const dryRun = Boolean(args.dryRun);
const strict = Boolean(args.strict);
const results = [];

if (!new Set(["all", "android", "ios"]).has(platform)) {
  fail("--platform must be all, android, or ios");
  printResults();
  process.exit(2);
}

if (
  platform !== "android" &&
  appleEnvironment !== "development" &&
  appleEnvironment !== "production"
) {
  fail(
    "--apple-environment is required for iOS and must be development or production",
  );
  printResults();
  process.exit(2);
}

// Dynamic apply does not provide Kotlin type-safe accessors, and would run
// after eager Groovy configuration. Leave custom setups to their owner before
// changing any generated file (including the independent Apple project).
if (platform === "all" || platform === "android") {
  for (const relative of [
    "src-tauri/gen/android/app/build.gradle.kts",
    "src-tauri/gen/android/app/build.gradle",
  ]) {
    const file = path.join(appDir, relative);
    const problem = googleServicesPreflightProblem(file);
    if (problem) {
      fail(`${problem} in ${relative}; refusing automatic migration before mutation; keep this setup and wire Firebase manually`);
      printResults();
      process.exit(1);
    }
  }
}

function googleServicesPreflightProblem(file, visited = new Set()) {
  if (!existsSync(file) || visited.has(file)) return undefined;
  visited.add(file);
  const text = readText(file);
  if (/\b(?:googleServices|[A-Za-z0-9_]*GoogleServices[A-Za-z0-9_]*)\b/.test(text)) {
    return "custom Google Services configuration";
  }
  for (const match of text.matchAll(/\bapply\s*(?:\(\s*from\s*=|from\s*:)/g)) {
    const tail = text.slice(match.index + match[0].length);
    const known = tail.match(/^[ \t]*["'](tauri\.build\.gradle(?:\.kts)?)["'](?=[ \t]*(?:\)|\r?\n|;|\/\/|$))/);
    if (!known) return "unsupported external Gradle script";
    const nested = googleServicesPreflightProblem(path.join(path.dirname(file), known[1]), visited);
    if (nested) return nested;
  }
  return undefined;
}

if (platform === "all" || platform === "ios") {
  await applyApplePushEntitlement();
}
if (platform === "all" || platform === "android") {
  await applyAndroidFirebaseWiring();
}
printResults();

if (
  results.some((result) => result.kind === "fail") ||
  (strict && results.some((result) => result.kind === "warn"))
) {
  process.exit(1);
}

async function applyApplePushEntitlement() {
  const appleDir = path.join(appDir, "src-tauri/gen/apple");
  if (!existsSync(appleDir)) {
    warn(
      "src-tauri/gen/apple is missing; run tauri ios init before applying iOS push wiring",
    );
    return;
  }

  const appleFiles = await collectFiles(appleDir);
  const entitlementFiles = appleFiles.filter((filePath) =>
    filePath.endsWith(".entitlements"),
  );
  if (entitlementFiles.length === 0) {
    warn(
      "no iOS .entitlements file found; add Push Notifications in Xcode, then rerun",
    );
    return;
  }

  for (const filePath of entitlementFiles) {
    const result = upsertRootApsEnvironmentStrict(
      readText(filePath),
      appleEnvironment,
    );
    if (!result.ok) {
      fail(
        `iOS aps-environment entitlement is invalid in ${relative(filePath)}: ${result.error}`,
      );
      continue;
    }
    const readback = readRootApsEnvironmentStrict(result.xml);
    if (!readback.ok || readback.value !== appleEnvironment) {
      fail(
        `iOS aps-environment readback verification failed for ${relative(filePath)}`,
      );
      continue;
    }
    writeIfChanged(filePath, result.xml, "iOS aps-environment entitlement");
  }

  // App Store downloads strip embedded.mobileprovision (Apple TN3125), so sync
  // the matching build-time Info.plist key alongside the signed entitlement.
  const infoPlists = findAppleAppInfoPlists(appleFiles, appleDir);
  if (infoPlists.length === 0) {
    warn(
      `no iOS app Info.plist found under src-tauri/gen/apple to sync ${TAKOS_APNS_ENVIRONMENT_PLIST_KEY}; rerun after tauri ios init`,
    );
    return;
  }
  for (const filePath of infoPlists) {
    const result = upsertRootPlistStringStrict(
      readText(filePath),
      TAKOS_APNS_ENVIRONMENT_PLIST_KEY,
      appleEnvironment,
    );
    if (!result.ok) {
      fail(
        `iOS Info.plist ${TAKOS_APNS_ENVIRONMENT_PLIST_KEY} is invalid in ${relative(filePath)}: ${result.error}`,
      );
      continue;
    }
    const readback = readRootPlistStringStrict(
      result.xml,
      TAKOS_APNS_ENVIRONMENT_PLIST_KEY,
    );
    if (!readback.ok || readback.value !== appleEnvironment) {
      fail(
        `iOS Info.plist ${TAKOS_APNS_ENVIRONMENT_PLIST_KEY} readback verification failed for ${relative(filePath)}`,
      );
      continue;
    }
    writeIfChanged(
      filePath,
      result.xml,
      `iOS Info.plist ${TAKOS_APNS_ENVIRONMENT_PLIST_KEY}`,
    );
  }
}

async function applyAndroidFirebaseWiring() {
  const androidDir = path.join(appDir, "src-tauri/gen/android");
  if (!existsSync(androidDir)) {
    warn(
      "src-tauri/gen/android is missing; run tauri android init before applying Android push wiring",
    );
    return;
  }

  const googleServices = path.join(androidDir, "app/google-services.json");
  if (existsSync(googleServices)) {
    ok("Android google-services.json is present");
  } else {
    warn(
      "Android google-services.json is missing at src-tauri/gen/android/app/google-services.json",
    );
  }

  const androidFiles = await collectFiles(androidDir);
  const projectGradle = findByRelative(androidFiles, androidDir, [
    "build.gradle.kts",
    "build.gradle",
  ]);
  const appGradle = findByRelative(androidFiles, androidDir, [
    "app/build.gradle.kts",
    "app/build.gradle",
  ]);
  const settingsGradle = findByRelative(androidFiles, androidDir, [
    "settings.gradle.kts",
    "settings.gradle",
  ]);

  if (settingsGradle) {
    writeIfChanged(
      settingsGradle,
      patchSettingsGradle(readText(settingsGradle)),
      "Android Google plugin repository",
    );
  } else {
    warn("Android settings Gradle file is missing");
  }

  if (projectGradle) {
    writeIfChanged(
      projectGradle,
      patchProjectGradle(
        readText(projectGradle),
        projectGradle.endsWith(".kts"),
      ),
      "Android project Google Services Gradle plugin",
    );
  } else {
    warn("Android project Gradle file is missing");
  }

  if (appGradle) {
    writeIfChanged(
      appGradle,
      patchAppGradle(readText(appGradle), appGradle.endsWith(".kts")),
      "Android app Firebase Messaging Gradle wiring",
    );
  } else {
    warn("Android app Gradle file is missing");
  }
}

function patchSettingsGradle(text) {
  const pluginBlock = findTopLevelBlock(text, "pluginManagement");
  if (pluginBlock) {
    const inner = text.slice(pluginBlock.openBrace + 1, pluginBlock.closeBrace);
    if (/\bgoogle\s*\(\s*\)/.test(stripGradleCommentsAndStrings(inner))) {
      return text;
    }
    const repoBlock = findTopLevelBlock(inner, "repositories");
    if (repoBlock) {
      const insertAt = pluginBlock.openBrace + 1 + repoBlock.openBrace + 1;
      return insertLineIntoBlock(text, insertAt, "        google()");
    }
    const repositories = [
      "    repositories {",
      "        google()",
      "        mavenCentral()",
      "        gradlePluginPortal()",
      "    }",
    ].join("\n");
    const insertAt = pluginBlock.openBrace + 1;
    return insertLineIntoBlock(text, insertAt, repositories);
  }
  const repositories = [
    "    repositories {",
    "        google()",
    "        mavenCentral()",
    "        gradlePluginPortal()",
    "    }",
  ].join("\n");
  return `pluginManagement {\n${repositories}\n}\n\n${text}`;
}

function patchProjectGradle(text, kotlinDsl) {
  const pluginLine = kotlinDsl
    ? '    id("com.google.gms.google-services") version "4.5.0" apply false'
    : "    id 'com.google.gms.google-services' version '4.5.0' apply false";
  const block = findTopLevelBlock(text, "plugins");
  if (block) {
    const inner = text.slice(block.openBrace + 1, block.closeBrace);
    const activeInner = stripGradleComments(inner);
    const hasActivePlugin =
      /\bid\s*(?:\(\s*["']com\.google\.gms\.google-services["']\s*\)|["']com\.google\.gms\.google-services["'])/.test(
        activeInner,
      );
    if (hasActivePlugin) {
      const updatedInner = replaceInUncommentedGradle(
        inner,
        /(id\s*\(?\s*["']com\.google\.gms\.google-services["']\s*\)?\s+version\s+["'])[0-9A-Za-z._+-]+(["']\s+apply\s+false)/g,
        (_, prefix, suffix) => `${prefix}4.5.0${suffix}`,
      );
      return `${text.slice(0, block.openBrace + 1)}${updatedInner}${text.slice(block.closeBrace)}`;
    }
    return insertLineIntoBlock(text, block.openBrace + 1, pluginLine);
  }
  return `plugins {\n${pluginLine}\n}\n\n${text}`;
}

function patchAppGradle(text, kotlinDsl) {
  // The native plugin reports push_unavailable without Firebase configuration.
  // Keep debug app builds usable then; release verification still requires it.
  const conditionalPlugin = kotlinDsl
    ? 'if (file("google-services.json").exists()) {\n    apply(plugin = "com.google.gms.google-services")\n}'
    : "if (file('google-services.json').exists()) {\n    apply plugin: 'com.google.gms.google-services'\n}";
  const bomLine = kotlinDsl
    ? '    implementation(platform("com.google.firebase:firebase-bom:34.19.0"))'
    : "    implementation platform('com.google.firebase:firebase-bom:34.19.0')";
  const messagingLine = kotlinDsl
    ? '    implementation("com.google.firebase:firebase-messaging")'
    : "    implementation 'com.google.firebase:firebase-messaging'";
  const installationsLine = kotlinDsl
    ? '    implementation("com.google.firebase:firebase-installations")'
    : "    implementation 'com.google.firebase:firebase-installations'";
  const migrated = removeLegacyGoogleServicesPluginDeclaration(text);
  const current = updateBomVersionInDependenciesBlock(migrated, "34.19.0");
  const dependencies = ensureDependenciesLine(
    ensureDependenciesLine(
      ensureDependenciesLine(
        current,
        bomLine,
        /\b(?:implementation|api|runtimeOnly)\s*\(?\s*platform\s*\(?\s*["']com\.google\.firebase:firebase-bom:[0-9A-Za-z._+-]+["']\s*\)?\s*\)?/,
      ),
      installationsLine,
      /\b(?:implementation|api|runtimeOnly)\s*\(?\s*["']com\.google\.firebase:firebase-installations(?::[0-9A-Za-z._+-]+)?["']\s*\)?/,
    ),
    messagingLine,
    /\b(?:implementation|api|runtimeOnly)\s*\(?\s*["']com\.google\.firebase:firebase-messaging(?::[0-9A-Za-z._+-]+)?["']\s*\)?/,
  );
  const activeConditional = stripGradleComments(dependencies);
  const hasConditionalPlugin =
    /if\s*\(\s*file\s*\(\s*["']google-services\.json["']\s*\)\.exists\s*\(\s*\)\s*\)\s*\{[\s\S]*?com\.google\.gms\.google-services[\s\S]*?\}/.test(
      activeConditional,
    );
  return hasConditionalPlugin
    ? dependencies
    : `${dependencies.trimEnd()}\n\n${conditionalPlugin}\n`;
}

function removeLegacyGoogleServicesPluginDeclaration(text) {
  const active = stripGradleComments(text);
  const declRe =
    /^[ \t]*(id\s*(?:\(\s*["']com\.google\.gms\.google-services["']\s*\)|["']com\.google\.gms\.google-services["']))/gm;
  const edits = [];
  let match;
  while ((match = declRe.exec(active)) !== null) {
    const lineStart = match.index;
    const declEnd = lineStart + match[0].length;
    const declStart = declEnd - match[1].length;
    const lineEndIdx = text.indexOf("\n", declEnd);
    const lineEnd = lineEndIdx >= 0 ? lineEndIdx : text.length;
    const originalPrefix = text.slice(lineStart, declStart);
    const originalTail = text.slice(declEnd, lineEnd);
    // Preserve both preceding comment closers (`*/`) and trailing block
    // comments (`/* ...`) by removing the entire line ONLY when nothing other
    // than whitespace (or an optional `//` line comment) surrounds the declaration.
    if (
      /^[ \t]*$/.test(originalPrefix) &&
      /^[ \t]*(?:\/\/[^\n]*)?$/.test(originalTail)
    ) {
      edits.push({ start: lineStart, end: lineEnd, replacement: "" });
    } else {
      edits.push({ start: declStart, end: declEnd, replacement: "" });
    }
  }
  if (edits.length === 0) return text;
  let result = "";
  let cursor = 0;
  for (const edit of edits) {
    result += text.slice(cursor, edit.start) + edit.replacement;
    cursor = edit.end;
  }
  result += text.slice(cursor);
  return result;
}

function updateBomVersionInDependenciesBlock(text, version) {
  const block = findTopLevelBlock(text, "dependencies");
  if (!block) return text;
  const inner = text.slice(block.openBrace + 1, block.closeBrace);
  const updatedInner = replaceInUncommentedGradle(
    inner,
    /(["']com\.google\.firebase:firebase-bom:)[0-9A-Za-z._+-]+(["'])/g,
    (_, prefix, suffix) => `${prefix}${version}${suffix}`,
  );
  return `${text.slice(0, block.openBrace + 1)}${updatedInner}${text.slice(block.closeBrace)}`;
}

function ensureDependenciesLine(text, line, activeArtifactPattern) {
  const block = findTopLevelBlock(text, "dependencies");
  if (block) {
    const inner = text.slice(block.openBrace + 1, block.closeBrace);
    const activeInner = stripGradleComments(inner);
    if (activeArtifactPattern.test(activeInner)) return text;
    return insertLineIntoBlock(text, block.openBrace + 1, line);
  }
  return `${text.trimEnd()}\n\ndependencies {\n${line}\n}\n`;
}

function insertLineIntoBlock(text, insertAt, line) {
  const tail = text.slice(insertAt);
  const startsWithNewline = tail.startsWith("\n") || tail.startsWith("\r\n");
  return `${text.slice(0, insertAt)}\n${line}${startsWithNewline ? "" : "\n"}${tail}`;
}

function stripGradleComments(text) {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    const next = text[index + 1];
    if (ch === "/" && next === "/") {
      out += "  ";
      index += 2;
      while (index < text.length && text[index] !== "\n") {
        out += " ";
        index += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      index += 2;
      while (index < text.length) {
        if (text[index] === "*" && text[index + 1] === "/") {
          out += "  ";
          index += 2;
          break;
        }
        out += text[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      index += 1;
      while (index < text.length) {
        if (text[index] === "\\" && index + 1 < text.length) {
          out += text.slice(index, index + 2);
          index += 2;
          continue;
        }
        out += text[index];
        if (text[index] === quote) {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}

function replaceInUncommentedGradle(text, regex, replacer) {
  const active = stripGradleComments(text);
  const edits = [];
  const matcher = new RegExp(
    regex.source,
    regex.flags.includes("g") ? regex.flags : `${regex.flags}g`,
  );
  let match;
  while ((match = matcher.exec(active)) !== null) {
    const replacement =
      typeof replacer === "function" ? replacer(...match) : replacer;
    edits.push({
      start: match.index,
      end: match.index + match[0].length,
      replacement,
    });
    if (match[0].length === 0) matcher.lastIndex += 1;
  }
  if (edits.length === 0) return text;
  let result = "";
  let cursor = 0;
  for (const edit of edits) {
    result += text.slice(cursor, edit.start) + edit.replacement;
    cursor = edit.end;
  }
  result += text.slice(cursor);
  return result;
}

function findTopLevelBlock(text, blockName) {
  const masked = stripGradleCommentsAndStrings(text);
  let depth = 0;
  for (let index = 0; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === "{") {
      depth += 1;
      continue;
    }
    if (char === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    if (!masked.startsWith(blockName, index)) continue;
    const prev = index > 0 ? masked[index - 1] : "";
    if (/[A-Za-z0-9_$.]/.test(prev)) continue;
    let cursor = index + blockName.length;
    if (/[A-Za-z0-9_$.]/.test(masked[cursor] ?? "")) continue;
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor += 1;
    if (masked[cursor] !== "{") continue;
    const openBrace = cursor;
    let blockDepth = 1;
    for (let end = openBrace + 1; end < masked.length; end += 1) {
      if (masked[end] === "{") blockDepth += 1;
      else if (masked[end] === "}") {
        blockDepth -= 1;
        if (blockDepth === 0) {
          return { start: index, openBrace, closeBrace: end };
        }
      }
    }
    return undefined;
  }
  return undefined;
}

function stripGradleCommentsAndStrings(text) {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    const next = text[index + 1];
    if (ch === "/" && next === "/") {
      out += "  ";
      index += 2;
      while (index < text.length && text[index] !== "\n") {
        out += " ";
        index += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      index += 2;
      while (index < text.length) {
        if (text[index] === "*" && text[index + 1] === "/") {
          out += "  ";
          index += 2;
          break;
        }
        out += text[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += " ";
      index += 1;
      while (index < text.length) {
        if (text[index] === "\\" && index + 1 < text.length) {
          out += "  ";
          index += 2;
          continue;
        }
        if (text[index] === quote) {
          out += " ";
          index += 1;
          break;
        }
        out += text[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}

function findByRelative(files, root, relativePaths) {
  const wanted = new Set(relativePaths);
  return files.find((filePath) =>
    wanted.has(normalizePath(path.relative(root, filePath))),
  );
}

function readText(filePath) {
  return readFileSync(filePath, "utf8");
}

function writeIfChanged(filePath, updated, label) {
  const current = readText(filePath);
  if (current === updated) {
    ok(`${label} already present: ${relative(filePath)}`);
    return;
  }
  if (dryRun) {
    warn(`${label} would be updated: ${relative(filePath)}`);
    return;
  }
  writeFileSync(filePath, updated);
  ok(`${label} updated: ${relative(filePath)}`);
}

async function collectFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const filePath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await collectFiles(filePath)));
    else if (entry.isFile()) files.push(filePath);
  }
  return files;
}

function normalizePath(filePath) {
  return filePath.split(path.sep).join("/");
}

function relative(filePath) {
  return normalizePath(path.relative(appDir, filePath));
}

function ok(message) {
  results.push({ kind: "ok", message });
}

function warn(message) {
  results.push({ kind: "warn", message });
}

function fail(message) {
  results.push({ kind: "fail", message });
}

function printResults() {
  console.log(`Tauri mobile push native apply (${platform}): ${appDir}`);
  for (const result of results) {
    const label =
      result.kind === "ok" ? "OK" : result.kind === "warn" ? "WARN" : "FAIL";
    console.log(`${label} ${result.message}`);
  }
}

function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg?.startsWith("--")) continue;
    const key = arg
      .slice(2)
      .replace(/-([a-z])/g, (_, char) => char.toUpperCase());
    if (key === "dryRun" || key === "strict") {
      parsed[key] = true;
      continue;
    }
    parsed[key] = argv[index + 1];
    index += 1;
  }
  return parsed;
}
