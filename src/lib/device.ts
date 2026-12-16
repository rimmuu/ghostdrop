import type { DeviceFormFactor } from "./types";

export interface LocalDeviceProfile {
  name: string;
  os: string;
  browser: string;
  formFactor: DeviceFormFactor;
  isSafari: boolean;
  isIOS: boolean;
  isSecureContext: boolean;
}

const STORAGE_KEY = "ghostdrop.deviceName.v1";
const MAX_NAME_LENGTH = 36;

export function sanitizeDeviceName(raw: string): string {
  const cleaned = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME_LENGTH);
  return cleaned;
}

export function detectLocalDevice(): LocalDeviceProfile {
  if (typeof navigator === "undefined") {
    return {
      name: "This Device",
      os: "Web",
      browser: "Browser",
      formFactor: "desktop",
      isSafari: false,
      isIOS: false,
      isSecureContext: true,
    };
  }

  const ua = navigator.userAgent || "";
  const platform = navigator.platform || "";
  const maxTouchPoints = navigator.maxTouchPoints || 0;

  const isIPad =
    /iPad/i.test(ua) || (platform === "MacIntel" && maxTouchPoints > 1);
  const isIPhone = /iPhone|iPod/i.test(ua);
  const isIOS = isIPhone || isIPad;
  const isAndroid = /Android/i.test(ua);
  const isMac = !isIOS && /Mac/i.test(ua);
  const isWindows = /Windows/i.test(ua);
  const isLinux = !isAndroid && /Linux/i.test(ua);

  let os = "Device";
  let formFactor: DeviceFormFactor = "desktop";

  if (isIPhone) {
    os = "iPhone";
    formFactor = "phone";
  } else if (isIPad) {
    os = "iPad";
    formFactor = "tablet";
  } else if (isAndroid) {
    os = "Android";
    formFactor = /Mobile/i.test(ua) ? "phone" : "tablet";
  } else if (isMac) {
    os = "Mac";
    formFactor = "laptop";
  } else if (isWindows) {
    os = "Windows";
    formFactor = "desktop";
  } else if (isLinux) {
    os = "Linux";
    formFactor = "desktop";
  }

  let browser = "Browser";
  if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/CriOS|Chrome\//i.test(ua) && !/OPR\//i.test(ua)) browser = "Chrome";
  else if (/FxiOS|Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Safari\//i.test(ua)) browser = "Safari";

  const isSafari = browser === "Safari" || isIOS;

  let savedName = "";
  try {
    savedName = sanitizeDeviceName(window.localStorage.getItem(STORAGE_KEY) || "");
  } catch {
    savedName = "";
  }

  const defaultName =
    os === "iPhone" || os === "iPad" || os === "Mac"
      ? `${os}`
      : `${os} ${browser}`;

  return {
    name: savedName || defaultName,
    os,
    browser,
    formFactor,
    isSafari,
    isIOS,
    isSecureContext: Boolean(window.isSecureContext),
  };
}

export function persistDeviceName(name: string): string {
  const sanitized = sanitizeDeviceName(name);
  if (!sanitized) return "";
  try {
    window.localStorage.setItem(STORAGE_KEY, sanitized);
  } catch {
    // Ignore storage quota / private mode failures
  }
  return sanitized;
}
