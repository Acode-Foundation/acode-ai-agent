import Cookies from "js-cookie";
import { Signal } from "../core/events";

export type SponsorConsent = "ask" | "allowed" | "declined";
// Bump the version when SPONSOR_DISCLOSURE adds data an earlier opt-in did not cover.
const KEY = "acode.ai-agent.sponsors.v2";
const PREVIOUS_KEY = "acode.ai-agent.sponsors.v1";
export const sponsorPreferencesChanged = new Signal<SponsorConsent>();

export const sponsorIdentityCleared = new Signal<void>();

let storageBlocked = false;

export const SPONSOR_DISCLOSURE =
  "Elo receives broad task topics, a random ID for each chat, the address of the app page, device and network information, and reads advertising consent signals. The chat ID is not Acode's own and is replaced when Acode restarts or you turn suggestions off. Elo stores an anonymous identifier in local storage and a cookie. Elo also receives ad interaction data, including where the card sits on screen, how much of it is visible, its size and the window size, where you tap inside it, and whether the tap attempts to open a link. Ad partners can receive network information and display or click notices. Your messages, code, files, and account details stay out of ad requests. Sponsored links open an external site. If this version of Acode cannot supply the required device consent signals, suggestions stay off.";

export function canRequestSponsors(): boolean {
  return isFreeAcode() && sponsorConsent() === "allowed";
}

export function sponsorConsent(): SponsorConsent {
  try {
    if (storageBlocked) return "declined";
    const value = localStorage.getItem(KEY);
    if (value === "allowed" || value === "declined") return value;
    // An opt-in to the previous disclosure must be asked again; a refusal still stands.
    return localStorage.getItem(PREVIOUS_KEY) === "declined" ? "declined" : "ask";
  } catch {
    return "ask";
  }
}

export function setSponsorConsent(value: SponsorConsent): void {
  try {
    localStorage.setItem(KEY, value);
    // An older plugin version must not revive an opt-in that was withdrawn here.
    localStorage.removeItem(PREVIOUS_KEY);
    storageBlocked = false;
  } catch {
    // Without durable consent, leave advertising disabled.
    storageBlocked = true;
    value = "declined";
  }
  if (value === "declined") clearSponsorIdentity();
  sponsorPreferencesChanged.emit(value);
}

export function clearSponsorIdentity(): void {
  for (const key of ["elo_visitor_id", "growl_visitor_id"]) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Cookie access may still be available.
    }
  }
  for (const name of ["_elo_state", "_growl_state"]) {
    try {
      // Match Elo's current-directory cookie scope and clear it before SDK reinitialization.
      Cookies.remove(name, { path: "", sameSite: "Lax", secure: location.protocol === "https:" });
    } catch {
      // The host may block cookies.
    }
  }
  // Invalidate live SDK sessions even when storage was empty or inaccessible.
  sponsorIdentityCleared.emit();
}

export function isFreeAcode(): boolean {
  try {
    return acode.require("config").HAS_PRO === false;
  } catch {
    return false;
  }
}
