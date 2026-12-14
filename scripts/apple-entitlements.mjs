import path from "node:path";

/**
 * Strict element-stack XML plist helpers for reading and updating top-level
 * `<string>` keys inside an Apple `.entitlements` or `Info.plist` root `<dict>`.
 * Rejects malformed XML, unclosed tags, non-`<dict>` roots, duplicate root keys,
 * and mismatched value types instead of silently skipping or corrupting files.
 */

export const TAKOS_APNS_ENVIRONMENT_PLIST_KEY = "TakosApnsEnvironment";

const PLIST_VALUE_TAGS = new Set([
  "dict",
  "array",
  "string",
  "integer",
  "real",
  "date",
  "data",
  "true",
  "false",
]);

const PLIST_LEAF_VALUE_TAGS = new Set([
  "string",
  "integer",
  "real",
  "date",
  "data",
]);

const XML_TOKEN_RE =
  /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE\b[^>]*>|<!\[CDATA\[[\s\S]*?\]\]>|<\s*(\/?)\s*([A-Za-z0-9:_-]+)((?:\s+[^<>]*?)?)(\/?)\s*>/g;

export function findAppleAppInfoPlists(files, appleDir) {
  const excludedSegments = new Set([
    "Pods",
    "build",
    "DerivedData",
    "Tests",
    "UITests",
  ]);
  return files.filter((filePath) => {
    if (path.basename(filePath) !== "Info.plist") return false;
    const rel = path.relative(appleDir, filePath).split(path.sep);
    if (
      rel.some(
        (segment) =>
          excludedSegments.has(segment) ||
          segment.endsWith(".xcodeproj") ||
          segment.endsWith(".xcworkspace") ||
          segment.endsWith(".framework") ||
          segment.endsWith(".bundle") ||
          segment.endsWith("Tests"),
      )
    ) {
      return false;
    }
    return true;
  });
}

export function readRootPlistStringStrict(xml, keyName) {
  const parsed = parseRootPlistDict(xml);
  if (!parsed.ok) return parsed;
  const matches = parsed.rootEntries.filter((entry) => entry.key === keyName);
  if (matches.length > 1) {
    return {
      ok: false,
      error: `Apple plist contains duplicate root <key>${keyName}</key> entries`,
    };
  }
  if (matches.length === 0) {
    return { ok: true, value: undefined };
  }
  const entry = matches[0];
  if (entry.valueTag !== "string") {
    return {
      ok: false,
      error: `Apple plist root key ${keyName} must have a <string> value, found <${entry.valueTag}>`,
    };
  }
  const trimmed = entry.value.trim();
  return { ok: true, value: trimmed || undefined };
}

export function readRootPlistString(xml, keyName) {
  const result = readRootPlistStringStrict(xml, keyName);
  return result.ok ? result.value : undefined;
}

export function readRootApsEnvironment(xml) {
  return readRootPlistString(xml, "aps-environment");
}

export function readRootApsEnvironmentStrict(xml) {
  return readRootPlistStringStrict(xml, "aps-environment");
}

export function upsertRootPlistStringStrict(xml, keyName, value) {
  const parsed = parseRootPlistDict(xml);
  if (!parsed.ok) return parsed;
  const matches = parsed.rootEntries.filter((entry) => entry.key === keyName);
  if (matches.length > 1) {
    return {
      ok: false,
      error: `Apple plist contains duplicate root <key>${keyName}</key> entries`,
    };
  }
  const escapedValue = escapeXmlText(value);
  if (matches.length === 1) {
    const entry = matches[0];
    if (entry.valueTag !== "string") {
      return {
        ok: false,
        error: `Apple plist root key ${keyName} must have a <string> value, found <${entry.valueTag}>`,
      };
    }
    return {
      ok: true,
      xml: `${xml.slice(0, entry.elementStart)}<string>${escapedValue}</string>${xml.slice(entry.elementEnd)}`,
    };
  }
  const escapedKey = escapeXmlText(keyName);
  const entrySnippet = `\t<key>${escapedKey}</key>\n\t<string>${escapedValue}</string>\n`;
  if (parsed.emptyRoot) {
    return {
      ok: true,
      xml: `${xml.slice(0, parsed.emptyRoot.start)}<dict>\n${entrySnippet}</dict>${xml.slice(parsed.emptyRoot.end)}`,
    };
  }
  const prefix = xml.slice(0, parsed.rootCloseStart);
  const needsLeadingNewline = prefix.length > 0 && !prefix.endsWith("\n");
  return {
    ok: true,
    xml: `${prefix}${needsLeadingNewline ? "\n" : ""}${entrySnippet}${xml.slice(parsed.rootCloseStart)}`,
  };
}

export function upsertRootApsEnvironmentStrict(xml, environment) {
  return upsertRootPlistStringStrict(xml, "aps-environment", environment);
}

export function upsertRootApsEnvironment(xml, environment) {
  const result = upsertRootApsEnvironmentStrict(xml, environment);
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.xml;
}

function parseRootPlistDict(xml) {
  if (typeof xml !== "string" || !xml.trim()) {
    return { ok: false, error: "Apple plist is empty" };
  }

  XML_TOKEN_RE.lastIndex = 0;
  let lastIndex = 0;
  let sawPlist = false;
  let plistClosed = false;
  let sawRootDict = false;
  let rootDictClosed = false;
  let emptyRoot = undefined;
  let rootCloseStart = undefined;
  const rootEntries = [];
  const stack = [];

  let match;
  while ((match = XML_TOKEN_RE.exec(xml)) !== null) {
    const gap = xml.slice(lastIndex, match.index);
    const token = match[0];
    const tokenStart = match.index;
    const tokenEnd = match.index + token.length;
    lastIndex = tokenEnd;

    if (gap.includes("<") || gap.includes(">")) {
      return { ok: false, error: "Apple plist contains malformed tag syntax" };
    }
    if (gap.trim().length > 0) {
      return {
        ok: false,
        error: "Apple plist contains unexpected character data outside leaf elements",
      };
    }

    if (
      token.startsWith("<!--") ||
      token.startsWith("<?") ||
      token.startsWith("<!DOCTYPE") ||
      token.startsWith("<![CDATA[")
    ) {
      continue;
    }

    const isClose = match[1] === "/";
    const tag = match[2];
    const isSelfClosing = match[4] === "/";

    if (isClose && isSelfClosing) {
      return {
        ok: false,
        error: `Apple plist contains malformed tag ${token}`,
      };
    }

    if (!sawPlist) {
      if (isClose || tag !== "plist") {
        return {
          ok: false,
          error: `Apple plist must start with <plist>, found ${token}`,
        };
      }
      sawPlist = true;
      if (isSelfClosing) {
        return { ok: false, error: "Apple plist root <plist/> has no <dict>" };
      }
      stack.push({ tag: "plist" });
      continue;
    }

    if (plistClosed) {
      return {
        ok: false,
        error: `Apple plist contains unexpected trailing element ${token}`,
      };
    }

    if (isClose) {
      const top = stack[stack.length - 1];
      if (!top || top.tag !== tag) {
        return {
          ok: false,
          error: `Apple plist has mismatched closing tag </${tag}>`,
        };
      }
      if (top.tag === "dict" && top.expecting === "value") {
        return {
          ok: false,
          error: `Apple plist <key>${top.currentKey}</key> is missing its value`,
        };
      }
      stack.pop();
      if (top.tag === "dict" && top.isRoot) {
        rootDictClosed = true;
        rootCloseStart = tokenStart;
      } else if (top.tag === "plist") {
        if (!sawRootDict) {
          return { ok: false, error: "Apple plist has no root <dict>" };
        }
        plistClosed = true;
      } else {
        completeContainerValueInParent(stack, top, tokenEnd, rootEntries);
      }
      continue;
    }

    const parent = stack[stack.length - 1];
    if (!parent) {
      return { ok: false, error: `Unexpected tag ${token}` };
    }

    if (parent.tag === "plist") {
      if (sawRootDict) {
        return {
          ok: false,
          error: `Apple plist must contain exactly one root <dict>, found extra ${token}`,
        };
      }
      if (tag !== "dict") {
        return {
          ok: false,
          error: `Apple plist root element must be <dict>, found <${tag}>`,
        };
      }
      sawRootDict = true;
      if (isSelfClosing) {
        rootDictClosed = true;
        emptyRoot = { start: tokenStart, end: tokenEnd };
      } else {
        stack.push({
          tag: "dict",
          isRoot: true,
          expecting: "key",
          currentKey: undefined,
        });
      }
      continue;
    }

    if (parent.tag === "dict") {
      if (parent.expecting === "key") {
        if (tag !== "key") {
          return {
            ok: false,
            error: `Apple plist <dict> expected <key>, found ${token}`,
          };
        }
        if (isSelfClosing) {
          parent.currentKey = "";
          parent.expecting = "value";
          continue;
        }
        const keyContent = readLeafContent(xml, tokenEnd, "key");
        if (!keyContent.ok) return keyContent;
        parent.currentKey = decodeXmlEntities(keyContent.text);
        parent.expecting = "value";
        XML_TOKEN_RE.lastIndex = keyContent.afterClose;
        lastIndex = keyContent.afterClose;
        continue;
      }

      // Expecting value for parent.currentKey
      if (!PLIST_VALUE_TAGS.has(tag)) {
        return {
          ok: false,
          error: `Apple plist <dict> expected value element for <key>${parent.currentKey}</key>, found ${token}`,
        };
      }
      const keyForEntry = parent.currentKey;
      if (isSelfClosing) {
        if (parent.isRoot) {
          rootEntries.push({
            key: keyForEntry,
            valueTag: tag,
            elementStart: tokenStart,
            elementEnd: tokenEnd,
            value: "",
          });
        }
        parent.currentKey = undefined;
        parent.expecting = "key";
        continue;
      }
      if (tag === "true" || tag === "false") {
        return {
          ok: false,
          error: `Apple plist boolean <${tag}> must be self-closing`,
        };
      }
      if (PLIST_LEAF_VALUE_TAGS.has(tag)) {
        const leaf = readLeafContent(xml, tokenEnd, tag);
        if (!leaf.ok) return leaf;
        if (parent.isRoot) {
          rootEntries.push({
            key: keyForEntry,
            valueTag: tag,
            elementStart: tokenStart,
            elementEnd: leaf.afterClose,
            value: decodeXmlEntities(leaf.text),
          });
        }
        parent.currentKey = undefined;
        parent.expecting = "key";
        XML_TOKEN_RE.lastIndex = leaf.afterClose;
        lastIndex = leaf.afterClose;
        continue;
      }
      // Container value (<dict> or <array>)
      stack.push(
        tag === "dict"
          ? {
              tag: "dict",
              isRoot: false,
              expecting: "key",
              currentKey: undefined,
              parentKey: keyForEntry,
              elementStart: tokenStart,
            }
          : {
              tag: "array",
              parentKey: keyForEntry,
              elementStart: tokenStart,
            },
      );
      continue;
    }

    if (parent.tag === "array") {
      if (!PLIST_VALUE_TAGS.has(tag)) {
        return {
          ok: false,
          error: `Apple plist <array> cannot directly contain ${token}`,
        };
      }
      if (isSelfClosing) continue;
      if (tag === "true" || tag === "false") {
        return {
          ok: false,
          error: `Apple plist boolean <${tag}> must be self-closing`,
        };
      }
      if (PLIST_LEAF_VALUE_TAGS.has(tag)) {
        const leaf = readLeafContent(xml, tokenEnd, tag);
        if (!leaf.ok) return leaf;
        XML_TOKEN_RE.lastIndex = leaf.afterClose;
        lastIndex = leaf.afterClose;
        continue;
      }
      stack.push(
        tag === "dict"
          ? {
              tag: "dict",
              isRoot: false,
              expecting: "key",
              currentKey: undefined,
            }
          : { tag: "array" },
      );
    }
  }

  const trailing = xml.slice(lastIndex);
  if (trailing.includes("<") || trailing.includes(">") || trailing.trim()) {
    return { ok: false, error: "Apple plist contains malformed trailing content" };
  }
  if (!sawPlist || !plistClosed || !sawRootDict || !rootDictClosed || stack.length > 0) {
    return {
      ok: false,
      error: "Apple plist is incomplete or has unclosed elements",
    };
  }

  return {
    ok: true,
    rootEntries,
    emptyRoot,
    rootCloseStart,
  };
}

function completeContainerValueInParent(stack, closed, tokenEnd, rootEntries) {
  const parent = stack[stack.length - 1];
  if (!parent || parent.tag !== "dict") return;
  if (parent.isRoot && closed.parentKey !== undefined) {
    rootEntries.push({
      key: closed.parentKey,
      valueTag: closed.tag,
      elementStart: closed.elementStart,
      elementEnd: tokenEnd,
      value: "",
    });
  }
  parent.currentKey = undefined;
  parent.expecting = "key";
}

function readLeafContent(xml, contentStart, tagName) {
  const closeTagRe = new RegExp(`<\\s*\\/\\s*${tagName}\\s*>`, "g");
  closeTagRe.lastIndex = contentStart;
  const closeMatch = closeTagRe.exec(xml);
  if (!closeMatch) {
    return {
      ok: false,
      error: `Apple plist <${tagName}> element is missing closing </${tagName}>`,
    };
  }
  const inner = xml.slice(contentStart, closeMatch.index);
  if (inner.includes("<")) {
    return {
      ok: false,
      error: `Apple plist <${tagName}> element cannot contain nested markup`,
    };
  }
  if (inner.includes("]]>")) {
    return {
      ok: false,
      error: `Apple plist <${tagName}> element contains invalid ']]>' sequence`,
    };
  }
  if (hasInvalidXmlEntity(inner)) {
    return {
      ok: false,
      error: `Apple plist <${tagName}> element contains unescaped '&' or invalid XML entity reference`,
    };
  }
  return {
    ok: true,
    text: inner,
    afterClose: closeMatch.index + closeMatch[0].length,
  };
}

function hasInvalidXmlEntity(text) {
  let index = 0;
  while ((index = text.indexOf("&", index)) !== -1) {
    const rest = text.slice(index);
    const valid = /^&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9A-Fa-f]+));/.exec(
      rest,
    );
    if (!valid) return true;
    if (valid[2] !== undefined || valid[3] !== undefined) {
      const codePoint =
        valid[2] !== undefined
          ? Number.parseInt(valid[2], 10)
          : Number.parseInt(valid[3], 16);
      if (!isValidXml10Char(codePoint)) return true;
    }
    index += valid[0].length;
  }
  return false;
}

function isValidXml10Char(codePoint) {
  if (!Number.isSafeInteger(codePoint)) return false;
  return (
    codePoint === 0x09 ||
    codePoint === 0x0a ||
    codePoint === 0x0d ||
    (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
    (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
    (codePoint >= 0x10000 && codePoint <= 0x10ffff)
  );
}

function escapeXmlText(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function decodeXmlEntities(text) {
  return text.replace(
    /&(amp|lt|gt|quot|apos|#(\d+)|#x([0-9A-Fa-f]+));/g,
    (match, name, dec, hex) => {
      if (name === "amp") return "&";
      if (name === "lt") return "<";
      if (name === "gt") return ">";
      if (name === "quot") return '"';
      if (name === "apos") return "'";
      const codePoint = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
      return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match;
    },
  );
}
