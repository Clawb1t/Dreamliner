import type { AutomodConfig, AutomodRuleConfig } from "../../../../config/schemas/automod.js";
import { isKnownMaliciousHost, scoreDomainHeuristics } from "../detectors/domainIntel.js";
import { boolSetting, stringListSetting } from "../detectors/types.js";

/** Decides whether what a QR code says is a problem, and why. */

/** Discord's "log in by scanning" codes. Shared in a chat, they hand over the account of whoever scans them. */
const LOGIN_RE = /^https?:\/\/(?:[\w-]+\.)?discord(?:app)?\.com\/ra\//i;
const INVITE_RE = /(?:discord\.gg|discord(?:app)?\.com\/invite)\/[a-z0-9-]+/i;
const MIN_SCORE = 3;

export type CodeMode = "risky" | "any";
export const codeMode = (rule: AutomodRuleConfig | undefined): CodeMode => (rule?.settings.mode === "any" ? "any" : "risky");

function hostOf(text: string): string | null {
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : /^[\w-]+(\.[\w-]+)+([/?#]|$)/.test(text) ? `https://${text}` : null;
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    return url.protocol === "http:" || url.protocol === "https:" ? url.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

const onList = (host: string, domains: string[]) => domains.some((d) => host === d.toLowerCase() || host.endsWith(`.${d.toLowerCase()}`));

/** Why a code would be flagged, or null when it's fine. */
export async function judgeCode(
  text: string,
  rule: AutomodRuleConfig,
  config: Pick<AutomodConfig, "rules">,
  lookup: (host: string) => Promise<boolean> = isKnownMaliciousHost,
): Promise<{ reason: string; detail: string } | null> {
  if (LOGIN_RE.test(text)) return { reason: "Discord login QR code", detail: "scanning it hands over the account" };
  const host = hostOf(text);
  if (boolSetting(rule, "invites", true) && INVITE_RE.test(text)) return { reason: "Discord invite in a QR code", detail: text.slice(0, 80) };
  if (host) {
    if (config.rules.links && onList(host, stringListSetting(config.rules.links, "blocked_domains"))) {
      return { reason: "QR code to a blocked domain", detail: host };
    }
    const trusted = config.rules.domain_intel ? stringListSetting(config.rules.domain_intel, "trusted_domains") : [];
    if (!onList(host, trusted)) {
      if (await lookup(host)) return { reason: "QR code to a known malicious domain", detail: host };
      const { score, reasons } = scoreDomainHeuristics(host);
      if (score >= MIN_SCORE) return { reason: "QR code to a suspicious domain", detail: `${host} (${reasons.join(", ")})` };
    }
  }
  return codeMode(rule) === "any" ? { reason: "QR code", detail: (host ?? text).slice(0, 80) } : null;
}
