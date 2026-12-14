import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL("../../", import.meta.url));
const doctorScript = path.join(rootDir, "scripts/check-tauri-mobile.mjs");
const appleEntitlementsScript = path.join(
  rootDir,
  "scripts/apple-entitlements.mjs",
);
const releaseVersionsScript = path.join(
  rootDir,
  "scripts/mobile-release-versions.mjs",
);
const pushApplyScript = path.join(
  rootDir,
  "scripts/apply-tauri-mobile-push-native.mjs",
);
const manifestApplyScript = path.join(
  rootDir,
  "scripts/apply-tauri-mobile-android-manifest.mjs",
);
const initScript = path.join(rootDir, "scripts/init-tauri-mobile-native.mjs");

const VALID_IOS_PUSH_SWIFT = `
import Foundation
import ObjectiveC
import Tauri
import UIKit
import UserNotifications

final class MobilePushPlugin: Plugin {
    private var activatedEvents = Set<String>()
    private var registrationRequested = false
    private let tokenRequestTimeoutSeconds: TimeInterval = 20
    private func timeoutPendingTokenInvoke() {}
    private func wire() {
        UIApplication.shared.registerForRemoteNotifications()
        UIApplication.shared.unregisterForRemoteNotifications()
        _ = "didRegisterForRemoteNotificationsWithDeviceToken"
        _ = "didFailToRegisterForRemoteNotificationsWithError"
        _ = "requestAuthorization"
        _ = UNPushNotificationTrigger.self
        _ = ["notification-received", "notification-tapped", "token-refresh"]
    }
    private func checkEvent(_ event: String) -> Bool {
        activatedEvents.contains(event)
    }
}

private func apnsEnvironment() -> String? {
    if let url = Bundle.main.url(
           forResource: "embedded", withExtension: "mobileprovision"),
       let data = try? Data(contentsOf: url),
       let start = data.range(of: Data("<?xml".utf8)),
       let end = data.range(
           of: Data("</plist>".utf8), in: start.lowerBound..<data.endIndex),
       let plist = (try? PropertyListSerialization.propertyList(
           from: data.subdata(in: start.lowerBound..<end.upperBound),
           format: nil)) as? [String: Any],
       let entitlements = plist["Entitlements"] as? [String: Any],
       let value = entitlements["aps-environment"] as? String {
        return mapApnsEnvironment(value)
    }
    if let configured = Bundle.main.object(
           forInfoDictionaryKey: "TakosApnsEnvironment") as? String {
        return mapApnsEnvironment(configured)
    }
    return nil
}

private func mapApnsEnvironment(_ raw: String) -> String? {
    switch raw {
    case "development":
        return "sandbox"
    case "production":
        return "production"
    default:
        return nil
    }
}
`;

function makePngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, "ascii");
  data.copy(chunk, 8);
  // Zero CRC is sufficient for structural chunk-boundary/colorType/tRNS inspection.
  chunk.writeUInt32BE(0, 8 + data.length);
  return chunk;
}

function makeEncodedPng(
  colorType: number,
  options: { readonly includeTrns?: boolean; readonly truncated?: boolean } = {},
): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(1, 0);
  ihdrData.writeUInt32BE(1, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = colorType;
  const ihdr = makePngChunk("IHDR", ihdrData);
  if (options.truncated) {
    return Buffer.concat([sig, ihdr]);
  }
  const chunks: Buffer[] = [sig, ihdr];
  if (options.includeTrns) {
    const trnsData =
      colorType === 2
        ? Buffer.from([0, 0, 0, 0, 0, 0])
        : colorType === 0
          ? Buffer.from([0, 0])
          : Buffer.from([0]);
    chunks.push(makePngChunk("tRNS", trnsData));
  }
  if (colorType === 3) {
    chunks.push(makePngChunk("PLTE", Buffer.from([255, 255, 255])));
  }
  chunks.push(makePngChunk("IDAT", Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01])));
  chunks.push(makePngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function writeFile(appDir: string, relative: string, content: string | Buffer) {
  const target = path.join(appDir, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function runDoctor(
  iosSwift: string,
  options: {
    readonly androidGradle?: string;
    readonly iosIconBuffer?: Buffer;
    readonly appleEntitlementsXml?: string;
    readonly appleInfoPlistXml?: string;
  } = {},
): string {
  const appDir = mkdtempSync(path.join(tmpdir(), "kit-mobile-push-doctor-"));
  try {
    writeFile(
      appDir,
      "package.json",
      JSON.stringify({
        name: "fixture-mobile",
        version: "0.1.0",
        dependencies: {},
      }),
    );
    writeFile(
      appDir,
      "src-tauri/Cargo.toml",
      '[package]\nname = "fixture-mobile"\nversion = "0.1.0"\n[dependencies]\ntauri-plugin-mobile-push = { path = "plugins/mobile-push" }\n',
    );
    writeFile(
      appDir,
      "src-tauri/capabilities/mobile.json",
      JSON.stringify({
        platforms: ["iOS", "android"],
        permissions: ["mobile-push:default"],
      }),
    );
    writeFile(
      appDir,
      "src-tauri/src/lib.rs",
      "tauri_plugin_mobile_push::init()\n",
    );
    writeFile(
      appDir,
      "src/native.ts",
      'import { m } from "./mobile-push.ts";\nconst x = { mobilePush: m };\n',
    );
    writeFile(
      appDir,
      "src-tauri/plugins/mobile-push/Cargo.toml",
      'publish = false\nlicense = "AGPL-3.0-only"\n',
    );
    writeFile(
      appDir,
      "src-tauri/plugins/mobile-push/android/build.gradle.kts",
      options.androidGradle ??
        'dependencies {\n    implementation("androidx.appcompat:appcompat:1.7.0")\n}\n',
    );
    writeFile(
      appDir,
      "src-tauri/plugins/mobile-push/android/src/main/java/MobilePushPlugin.kt",
      "FirebaseMessaging.getInstance().register()\nFirebaseMessaging.getInstance().unregister()\nFirebaseInstallations.getInstance().id\nREGISTRATION_REQUEST_TIMEOUT_MILLIS\nAtomicBoolean(false)\n",
    );
    writeFile(
      appDir,
      "src-tauri/plugins/mobile-push/android/src/main/java/TakosFirebaseMessagingService.kt",
      "class S : FirebaseMessagingService() { override fun onRegistered() {}; override fun onMessageReceived() {} }\n",
    );
    writeFile(
      appDir,
      "src-tauri/plugins/mobile-push/android/src/main/java/MobilePushRuntime.kt",
      "if (event in activatedEvents) {}\n",
    );
    writeFile(
      appDir,
      "src-tauri/plugins/mobile-push/android/src/main/AndroidManifest.xml",
      'jp.takos.mobile.push.TakosFirebaseMessagingService com.google.firebase.MESSAGING_EVENT POST_NOTIFICATIONS firebase_messaging_installation_id_enabled firebase_messaging_auto_init_enabled android:value="false"\n',
    );
    writeFile(
      appDir,
      "src-tauri/plugins/mobile-push/ios/Sources/MobilePushPlugin.swift",
      iosSwift,
    );
    if (options.iosIconBuffer !== undefined) {
      writeFile(
        appDir,
        "src-tauri/icons/ios/AppIcon-512@2x.png",
        options.iosIconBuffer,
      );
    }
    if (options.appleEntitlementsXml !== undefined) {
      writeFile(
        appDir,
        "src-tauri/gen/apple/App.entitlements",
        options.appleEntitlementsXml,
      );
    }
    if (options.appleInfoPlistXml !== undefined) {
      writeFile(
        appDir,
        "src-tauri/gen/apple/App_iOS/Info.plist",
        options.appleInfoPlistXml,
      );
    }

    const result = spawnSync(
      process.execPath,
      [
        doctorScript,
        "--app-dir",
        appDir,
        "--product",
        "fixture",
        "--scheme",
        "fixture",
        "--product-name",
        "Fixture",
        "--dev-port",
        "1440",
        "--remote-push-plugin",
        "mobile-push",
      ],
      { encoding: "utf8", timeout: 10_000, env: { ...process.env, PATH: "" } },
    );
    expect(result.error).toBeUndefined();
    return result.stdout;
  } finally {
    rmSync(appDir, { recursive: true, force: true });
  }
}

test("M-01 / #13 / #33: doctor accepts embedded.mobileprovision + Info.plist TakosApnsEnvironment, strips comments, and rejects SecTask / DEBUG / whitespace fallbacks", () => {
  const passOutput = runDoctor(
    `${VALID_IOS_PUSH_SWIFT}\n// Note: never use SecTaskCopyValueForEntitlement or #if DEBUG\n`,
    {
      appleEntitlementsXml:
        '<?xml version="1.0"?><plist version="1.0"><dict><key>aps-environment</key><string>production</string></dict></plist>',
      appleInfoPlistXml:
        '<?xml version="1.0"?><plist version="1.0"><dict><key>TakosApnsEnvironment</key><string>production</string></dict></plist>',
    },
  );
  expect(passOutput).toContain(
    "OK iOS plugin separates permission from bounded session registration, unregisters on logout, and derives APNs environment fail-closed from embedded.mobileprovision and build-synced Info.plist TakosApnsEnvironment without macOS-only SecTask APIs",
  );
  expect(passOutput).toContain(
    "OK iOS Info.plist TakosApnsEnvironment matches aps-environment: production",
  );
  expect(passOutput).toContain(
    "OK Android mobile-push plugin declares androidx.appcompat:appcompat",
  );

  // Missing Info.plist TakosApnsEnvironment match warns/fails against aps-environment.
  const mismatchedInfoPlist = runDoctor(VALID_IOS_PUSH_SWIFT, {
    appleEntitlementsXml:
      '<?xml version="1.0"?><plist version="1.0"><dict><key>aps-environment</key><string>production</string></dict></plist>',
    appleInfoPlistXml:
      '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleName</key><string>Fixture</string></dict></plist>',
  });
  expect(mismatchedInfoPlist).toContain(
    "iOS Info.plist TakosApnsEnvironment (missing) does not match aps-environment (production)",
  );

  // Missing Info.plist altogether MUST warn/fail rather than silently skipping App Store verification.
  const missingInfoPlist = runDoctor(VALID_IOS_PUSH_SWIFT, {
    appleEntitlementsXml:
      '<?xml version="1.0"?><plist version="1.0"><dict><key>aps-environment</key><string>production</string></dict></plist>',
  });
  expect(missingInfoPlist).toContain(
    "iOS app Info.plist is missing under src-tauri/gen/apple",
  );

  // Forbidden constructs (including whitespace variants) MUST fail loudly.
  for (const badSnippet of [
    `${VALID_IOS_PUSH_SWIFT}\nlet _ = SecTaskCopyValueForEntitlement(nil, "a" as CFString, nil)\n`,
    `${VALID_IOS_PUSH_SWIFT}\nlet _ = SecTaskCreateFromSelf(nil)\n`,
    `${VALID_IOS_PUSH_SWIFT}\n#if   DEBUG\n#endif\n`,
    `${VALID_IOS_PUSH_SWIFT}\nlet env = apnsEnvironment() ??   "production"\n`,
    VALID_IOS_PUSH_SWIFT.replace("return nil\n    }\n}", 'return "production"\n    }\n}'),
    VALID_IOS_PUSH_SWIFT.replace("PropertyListSerialization", "OtherParser"),
    VALID_IOS_PUSH_SWIFT.replace("TakosApnsEnvironment", "OtherKey"),
  ]) {
    const output = runDoctor(badSnippet);
    expect(output).toContain(
      "FAIL iOS plugin separates permission from bounded session registration",
    );
  }
});

test("P0-02, P0-04, #31 & #33: doctor rejects commented/partial AppCompat, RGB/grayscale/indexed tRNS PNGs, RGBA PNGs, and truncated PNGs", () => {
  for (const badGradle of [
    "dependencies {}\n",
    'dependencies {\n    // implementation("androidx.appcompat:appcompat:1.7.0")\n}\n',
    'dependencies {\n    /* implementation("androidx.appcompat:appcompat:1.7.0") */\n}\n',
    'dependencies {\n    implementation("androidx.appcompat:appcompat-resources:1.7.0")\n}\n',
    'dependencies {\n    testImplementation("androidx.appcompat:appcompat:1.7.0")\n}\n',
  ]) {
    const output = runDoctor(VALID_IOS_PUSH_SWIFT, { androidGradle: badGradle });
    expect(output).toContain(
      "FAIL Android mobile-push plugin declares androidx.appcompat:appcompat",
    );
  }

  // Valid encoded opaque RGB PNG passes.
  const opaqueIcon = runDoctor(VALID_IOS_PUSH_SWIFT, {
    iosIconBuffer: makeEncodedPng(2),
  });
  expect(opaqueIcon).toContain(
    "OK iOS app icons are opaque PNGs without an alpha channel",
  );

  // RGBA, RGB+tRNS, grayscale+tRNS, indexed+tRNS, and truncated IHDR-only PNGs ALL fail.
  for (const badIcon of [
    makeEncodedPng(6),
    makeEncodedPng(2, { includeTrns: true }),
    makeEncodedPng(0, { includeTrns: true }),
    makeEncodedPng(3, { includeTrns: true }),
    makeEncodedPng(2, { truncated: true }),
  ]) {
    const output = runDoctor(VALID_IOS_PUSH_SWIFT, { iosIconBuffer: badIcon });
    expect(output).toContain(
      "FAIL iOS app icons must be opaque RGB PNGs without an alpha channel",
    );
  }
});

test("P2-20, #13, #27 & #28: Apple entitlements helper handles nested dicts and self-closing <string/>, rejects duplicates/malformed XML, and apply script fails loudly & syncs Info.plist", () => {
  const nestedXml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
\t<key>com.example.nested</key>
\t<dict>
\t\t<key>aps-environment</key>
\t\t<string>nested-bogus</string>
\t</dict>
</dict>
</plist>
`;
  const selfClosingXml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
\t<key>aps-environment</key>
\t<string/>
\t<key>com.apple.developer.associated-domains</key>
\t<string>applinks:example.com</string>
</dict>
</plist>
`;
  const duplicateXml = `<?xml version="1.0"?>
<plist version="1.0"><dict>
\t<key>aps-environment</key><string>development</string>
\t<key>aps-environment</key><string>production</string>
</dict></plist>`;
  const nonDictRootXml = `<?xml version="1.0"?><plist version="1.0"><array/></plist>`;
  const unclosedXml = `<?xml version="1.0"?><plist version="1.0"><dict><key>aps-environment</key><string>development</string>`;
  const rawAmpersandXml = `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleName</key><string>Music & News</string><key>aps-environment</key><string>development</string></dict></plist>`;
  const trailingSpaceKeyXml = `<?xml version="1.0"?><plist version="1.0"><dict><key>aps-environment </key><string>development</string></dict></plist>`;

  const probe = spawnSync(
    process.execPath,
    [
      "-e",
      `import {
  readRootApsEnvironment,
  upsertRootApsEnvironment,
  upsertRootApsEnvironmentStrict,
} from ${JSON.stringify(appleEntitlementsScript)};
const nested = upsertRootApsEnvironment(${JSON.stringify(nestedXml)}, "production");
const selfClosed = upsertRootApsEnvironment(${JSON.stringify(selfClosingXml)}, "production");
const dup = upsertRootApsEnvironmentStrict(${JSON.stringify(duplicateXml)}, "production");
const arr = upsertRootApsEnvironmentStrict(${JSON.stringify(nonDictRootXml)}, "production");
const trunc = upsertRootApsEnvironmentStrict(${JSON.stringify(unclosedXml)}, "production");
const rawAmp = upsertRootApsEnvironmentStrict(${JSON.stringify(rawAmpersandXml)}, "production");
const trailingSpaceBefore = readRootApsEnvironment(${JSON.stringify(trailingSpaceKeyXml)});
console.log(JSON.stringify({
  nestedBefore: readRootApsEnvironment(${JSON.stringify(nestedXml)}),
  nestedAfter: readRootApsEnvironment(nested),
  nested,
  selfClosedAfter: readRootApsEnvironment(selfClosed),
  selfClosed,
  dupOk: dup.ok,
  arrOk: arr.ok,
  truncOk: trunc.ok,
  rawAmpOk: rawAmp.ok,
  trailingSpaceBefore,
}));`,
    ],
    { encoding: "utf8" },
  );
  expect(probe.status).toBe(0);
  const parsed = JSON.parse(probe.stdout) as {
    nestedBefore?: string;
    nestedAfter?: string;
    nested: string;
    selfClosedAfter?: string;
    selfClosed: string;
    dupOk: boolean;
    arrOk: boolean;
    truncOk: boolean;
    rawAmpOk: boolean;
    trailingSpaceBefore?: string;
  };
  expect(parsed.nestedBefore).toBeUndefined();
  expect(parsed.nestedAfter).toBe("production");
  expect(parsed.nested).toContain("<string>nested-bogus</string>");
  expect(parsed.selfClosedAfter).toBe("production");
  // Self-closing <string/> update must NOT delete or corrupt the adjacent entitlement!
  expect(parsed.selfClosed).toContain("com.apple.developer.associated-domains");
  expect(parsed.selfClosed).toContain("<string>applinks:example.com</string>");
  expect(parsed.dupOk).toBe(false);
  expect(parsed.arrOk).toBe(false);
  expect(parsed.truncOk).toBe(false);
  expect(parsed.rawAmpOk).toBe(false);
  expect(parsed.trailingSpaceBefore).toBeUndefined();

  // #28 & #13: apply-tauri-mobile-push-native fails loudly on malformed .entitlements AND syncs Info.plist!
  const appDir = mkdtempSync(path.join(tmpdir(), "kit-ios-apply-"));
  try {
    writeFile(appDir, "src-tauri/gen/apple/App.entitlements", unclosedXml);
    const badRun = spawnSync(
      "bun",
      [
        pushApplyScript,
        "--app-dir",
        appDir,
        "--platform",
        "ios",
        "--apple-environment",
        "production",
      ],
      { encoding: "utf8" },
    );
    expect(badRun.status).toBe(1);
    expect(badRun.stdout).toContain("FAIL iOS aps-environment entitlement is invalid");

    // Valid entitlements + Info.plist syncs both to production.
    writeFile(
      appDir,
      "src-tauri/gen/apple/App.entitlements",
      '<?xml version="1.0"?><plist version="1.0"><dict/></plist>\n',
    );
    writeFile(
      appDir,
      "src-tauri/gen/apple/App_iOS/Info.plist",
      '<?xml version="1.0"?><plist version="1.0"><dict>\n\t<key>CFBundleName</key>\n\t<string>App</string>\n</dict></plist>\n',
    );
    const goodRun = spawnSync(
      "bun",
      [
        pushApplyScript,
        "--app-dir",
        appDir,
        "--platform",
        "ios",
        "--apple-environment",
        "production",
      ],
      { encoding: "utf8" },
    );
    expect(goodRun.status).toBe(0);
    expect(
      readFileSync(
        path.join(appDir, "src-tauri/gen/apple/App_iOS/Info.plist"),
        "utf8",
      ),
    ).toContain("<key>TakosApnsEnvironment</key>\n\t<string>production</string>");
  } finally {
    rmSync(appDir, { recursive: true, force: true });
  }
});

test("#30: Gradle patcher handles inline blocks, commented plugins/dependencies, Groovy versions, and top-level dependencies", () => {
  const appDir = mkdtempSync(path.join(tmpdir(), "kit-gradle-patch-"));
  try {
    writeFile(
      appDir,
      "src-tauri/gen/android/settings.gradle",
      `pluginManagement { repositories {} }
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}
`,
    );
    writeFile(
      appDir,
      "src-tauri/gen/android/build.gradle.kts",
      `plugins { /* id("com.google.gms.google-services") version "4.4.0" apply false */ }
`,
    );
    writeFile(
      appDir,
      "src-tauri/gen/android/app/build.gradle.kts",
      `buildscript {
    dependencies {
        classpath("com.example:tool:1.0.0")
    }
}
plugins {
    id("com.android.application")
    id("com.google.gms.google-services") /* keep this multiline
       block comment intact */
}
// implementation("com.google.firebase:firebase-messaging")
dependencies {
    testImplementation("com.google.firebase:firebase-messaging")
    /* implementation("com.google.firebase:firebase-installations") */
}
`,
    );
    writeFile(
      appDir,
      "src-tauri/gen/android/app/google-services.json",
      "{}\n",
    );

    const result = spawnSync(
      "bun",
      [pushApplyScript, "--app-dir", appDir, "--platform", "android"],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);

    const settings = readFileSync(
      path.join(appDir, "src-tauri/gen/android/settings.gradle"),
      "utf8",
    );
    const pluginSection = settings.slice(
      0,
      settings.indexOf("dependencyResolutionManagement"),
    );
    expect(pluginSection).toContain("\n        google()\n");

    const rootGradle = readFileSync(
      path.join(appDir, "src-tauri/gen/android/build.gradle.kts"),
      "utf8",
    );
    expect(rootGradle).toContain(
      '\n    id("com.google.gms.google-services") version "4.5.0" apply false\n',
    );

    const appGradle = readFileSync(
      path.join(appDir, "src-tauri/gen/android/app/build.gradle.kts"),
      "utf8",
    );
    const buildscriptSection = appGradle.slice(
      0,
      appGradle.indexOf("plugins {"),
    );
    const appDepsSection = appGradle.slice(appGradle.indexOf("plugins {"));
    expect(buildscriptSection).not.toContain("firebase-messaging");
    expect(appDepsSection).toContain("/* keep this multiline\n       block comment intact */");
    expect(appDepsSection).toContain(
      '\n    implementation(platform("com.google.firebase:firebase-bom:34.19.0"))\n',
    );
    expect(appDepsSection).toContain(
      '\n    implementation("com.google.firebase:firebase-installations")\n',
    );
    expect(appDepsSection).toContain(
      '\n    implementation("com.google.firebase:firebase-messaging")\n',
    );
  } finally {
    rmSync(appDir, { recursive: true, force: true });
  }
});

test("#29: Android manifest patcher updates only opening tags of paired and single-quoted camera uses-feature elements without touching unrelated features", () => {
  const appDir = mkdtempSync(path.join(tmpdir(), "kit-manifest-camera-"));
  try {
    writeFile(
      appDir,
      "src-tauri/gen/android/app/src/main/AndroidManifest.xml",
      `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <!-- <uses-feature android:name="android.hardware.camera.autofocus" android:required="false" /> -->
    <uses-feature android:name="android.hardware.location.gps" android:required="true" />
    <uses-feature android:name='android.hardware.camera.any'></uses-feature>
    <uses-feature android:name="android.hardware.camera" android:required="true"></uses-feature>
    <application android:label="@string/app_name">
    </application>
</manifest>
`,
    );
    const result = spawnSync(
      "bun",
      [manifestApplyScript, "--app-dir", appDir, "--product", "takos"],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    const updated = readFileSync(
      path.join(
        appDir,
        "src-tauri/gen/android/app/src/main/AndroidManifest.xml",
      ),
      "utf8",
    );
    // Unrelated GPS feature stays intact.
    expect(updated).toContain(
      '<uses-feature android:name="android.hardware.location.gps" android:required="true" />',
    );
    // Paired elements get attributes ONLY on opening tag, NEVER on </uses-feature>!
    expect(updated).toContain(
      `<uses-feature android:name='android.hardware.camera.any' android:required="false" tools:replace="android:required"></uses-feature>`,
    );
    expect(updated).toContain(
      '<uses-feature android:name="android.hardware.camera" android:required="false"></uses-feature>',
    );
    expect(updated).toContain(
      '<uses-feature android:name="android.hardware.camera.autofocus" android:required="false" />',
    );
    expect(updated).not.toContain('</uses-feature android:');
  } finally {
    rmSync(appDir, { recursive: true, force: true });
  }
});

test("P0-04 & #32: native init syncs BOTH iOS and Android platform icons and fails loudly when generated icon destinations are missing", () => {
  const appDir = mkdtempSync(path.join(tmpdir(), "kit-init-icons-"));
  try {
    const binDir = path.join(appDir, "bin");
    const fakeBunx = path.join(binDir, "bunx");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      fakeBunx,
      `#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const platform = process.argv[3];
if (platform === "ios") {
  const appleDir = path.join(process.cwd(), "src-tauri/gen/apple");
  if (process.env.SKIP_ICON_DEST !== "1") {
    mkdirSync(path.join(appleDir, "Assets.xcassets/AppIcon.appiconset"), { recursive: true });
    writeFileSync(
      path.join(appleDir, "Assets.xcassets/AppIcon.appiconset/Contents.json"),
      JSON.stringify({ images: [{ filename: process.env.TEMPLATE_ICON_NAME ?? "AppIcon-512@2x.png" }] }),
    );
    writeFileSync(path.join(appleDir, "Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png"), "template-icon");
    if (process.env.TEMPLATE_ICON_NAME) {
      writeFileSync(path.join(appleDir, "Assets.xcassets/AppIcon.appiconset", process.env.TEMPLATE_ICON_NAME), "stale-template");
    }
  } else {
    mkdirSync(appleDir, { recursive: true });
  }
  mkdirSync(path.join(appleDir, "App_iOS"), { recursive: true });
  writeFileSync(path.join(appleDir, "App.entitlements"), '<?xml version="1.0"?><plist version="1.0"><dict/></plist>');
  writeFileSync(path.join(appleDir, "App_iOS/Info.plist"), '<?xml version="1.0"?><plist version="1.0"><dict/></plist>');
} else if (platform === "android") {
  const androidDir = path.join(process.cwd(), "src-tauri/gen/android");
  mkdirSync(path.join(androidDir, "app/src/main/res/mipmap-xxxhdpi"), { recursive: true });
  writeFileSync(path.join(androidDir, "settings.gradle"), "pluginManagement { repositories {} }\\n");
  writeFileSync(path.join(androidDir, "build.gradle.kts"), "plugins {}\\n");
  writeFileSync(path.join(androidDir, "app/build.gradle.kts"), "dependencies {}\\n");
  writeFileSync(
    path.join(androidDir, "app/src/main/AndroidManifest.xml"),
    '<?xml version="1.0" encoding="utf-8"?><manifest xmlns:android="http://schemas.android.com/apk/res/android">\\n    <application android:label="App"></application>\\n</manifest>\\n',
  );
  writeFileSync(path.join(androidDir, "app/src/main/res/mipmap-xxxhdpi/ic_launcher.png"), "template-android-icon");
}
`,
    );
    chmodSync(fakeBunx, 0o755);
    writeFile(appDir, "src/product.ts", 'export const p = { product: "fixture" };\n');
    writeFile(appDir, "src-tauri/icons/ios/AppIcon-512@2x.png", "product-ios-icon");
    writeFile(
      appDir,
      "src-tauri/icons/android/mipmap-xxxhdpi/ic_launcher.png",
      "product-android-icon",
    );

    // 1. Missing iOS iconset destination MUST fail loudly (exit 1).
    const missingDest = spawnSync(
      "bun",
      [initScript, "--app-dir", appDir, "--platform", "ios", "--apple-environment", "development"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          SKIP_ICON_DEST: "1",
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
        },
      },
    );
    expect(missingDest.status).toBe(1);

    // 1b. Contents.json referencing an unpopulated template filename MUST fail loudly (exit 1).
    const unpopulatedTemplate = spawnSync(
      "bun",
      [initScript, "--app-dir", appDir, "--platform", "ios", "--apple-environment", "development"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          TEMPLATE_ICON_NAME: "TemplateOnly.png",
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
        },
      },
    );
    expect(unpopulatedTemplate.status).toBe(1);

    // 2. Normal iOS sync copies icon and verifies Contents.json references.
    const iosOk = spawnSync(
      "bun",
      [initScript, "--app-dir", appDir, "--platform", "ios", "--apple-environment", "development"],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      },
    );
    expect(iosOk.status).toBe(0);
    expect(
      readFileSync(
        path.join(
          appDir,
          "src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png",
        ),
        "utf8",
      ),
    ).toBe("product-ios-icon");

    // 3. Normal Android sync copies checked-in Android launcher resources into res/.
    const androidOk = spawnSync(
      "bun",
      [initScript, "--app-dir", appDir, "--platform", "android"],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      },
    );
    expect(androidOk.status).toBe(0);
    expect(
      readFileSync(
        path.join(
          appDir,
          "src-tauri/gen/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png",
        ),
        "utf8",
      ),
    ).toBe("product-android-icon");
  } finally {
    rmSync(appDir, { recursive: true, force: true });
  }
});

test("#35: Cargo release version reader selects source-less local crate over registry dependencies and rejects ambiguous local duplicates", () => {
  const appDir = mkdtempSync(path.join(tmpdir(), "kit-cargo-toml-"));
  try {
    writeFile(
      appDir,
      "package.json",
      JSON.stringify({ name: "fixture", version: "1.2.3" }),
    );
    writeFile(
      appDir,
      "src-tauri/Cargo.toml",
      `[package]\nname = 'fixture-app' # inline comment\nversion = "1.2.3" # release\n`,
    );
    // Registry dependency with the SAME name appears BEFORE the local workspace crate!
    writeFile(
      appDir,
      "src-tauri/Cargo.lock",
      `[[package]]\nname = "fixture-app"\nversion = "9.9.9"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n\n[[package]]\nname = 'fixture-app'\nversion = '1.2.3'\n`,
    );
    const runProbe = () =>
      spawnSync(
        process.execPath,
        [
          "-e",
          `import { inspectMobileReleaseVersions } from ${JSON.stringify(releaseVersionsScript)};
console.log(JSON.stringify(inspectMobileReleaseVersions(${JSON.stringify(appDir)}, "1.2.3")));`,
        ],
        { encoding: "utf8" },
      );

    const probe = runProbe();
    expect(probe.status).toBe(0);
    const inspection = JSON.parse(probe.stdout) as {
      issues: Array<{ id: string }>;
      cargoPackageName: string;
      cargoVersion: string;
      cargoLockVersion?: string;
    };
    expect(inspection.issues).toEqual([]);
    expect(inspection.cargoPackageName).toBe("fixture-app");
    expect(inspection.cargoVersion).toBe("1.2.3");
    expect(inspection.cargoLockVersion).toBe("1.2.3");

    // Duplicate source-less local packages must report ambiguity.
    writeFile(
      appDir,
      "src-tauri/Cargo.lock",
      `[[package]]\nname = "fixture-app"\nversion = "1.2.3"\n\n[[package]]\nname = "fixture-app"\nversion = "1.2.4"\n`,
    );
    const ambig = runProbe();
    expect(ambig.status).toBe(0);
    const ambigInspection = JSON.parse(ambig.stdout) as {
      issues: Array<{ id: string }>;
    };
    expect(
      ambigInspection.issues.some(
        (issue) => issue.id === "version.cargo_lock_package_ambiguous",
      ),
    ).toBe(true);
  } finally {
    rmSync(appDir, { recursive: true, force: true });
  }
});
