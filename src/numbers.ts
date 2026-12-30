import { CANADA, TOLL_FREE, US, US_TERRITORIES } from "./area-codes";

const E164 = /^\+[1-9]\d{7,14}$/;
const SHORT_CODE = /^\+?1?([2-9]11|988)$/;
const N11 = /^[2-9]11$/;

// Why a number can't be called, or null if it can. Only listed area codes pass, so an unknown one is refused.
// Toll-free numbers pass: the business that owns the number pays for the call, and many can only be reached that way.
// US territories don't: carriers often treat them as separate destinations, with their own prices.
export function refusedNumber(to: unknown): string | null {
  if (typeof to !== "string") return "to must be an E.164 number like +14155550100";
  if (SHORT_CODE.test(to)) return "number not allowed: phonecall never calls 911, 988 or other N11 service codes";
  if (!E164.test(to)) return "to must be an E.164 number like +14155550100";
  if (!to.startsWith("+1")) return "number not allowed: phonecall only calls US and Canadian numbers, which start with +1";
  const [, area, exchange] = to.match(/^\+1(\d{3})([2-9]\d{2})\d{4}$/) ?? [];
  if (!area) return "number not allowed: this isn't a valid US or Canadian number. After +1 it needs a 3-digit area code and 7 more digits";
  if (TOLL_FREE.has(area)) return null;
  if (N11.test(area) || N11.test(exchange) || area === "988") return "number not allowed: phonecall never calls 911, 988 or other N11 service codes";
  if (area === "900" || area === "976" || exchange === "976") return "number not allowed: 900 and 976 numbers charge premium rates";
  if (US_TERRITORIES.has(area)) return `number not allowed: area code ${area} is in a US territory, and phonecall only calls the 50 states, Washington DC and Canada`;
  if (US.has(area) || CANADA.has(area)) return null;
  return `number not allowed: ${area} isn't on phonecall's list of US and Canadian area codes. If it is a new one, run node scripts/area-codes.mjs and deploy again`;
}
