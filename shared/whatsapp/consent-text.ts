/**
 * The exact words of the WhatsApp acknowledgment at checkout, one entry per
 * version. Checkout renders the CURRENT version from here, and the server
 * stores the text of the version the shopper's browser reports. So the
 * consent evidence (wa_checkout_consent.consent_text) is word-for-word what
 * the shopper saw next to the box / option, and never text sent by the client.
 *
 * Arabic-primary versions (`primary: "ar"`, T4): the Arabic text is the
 * primary wording. Arabic checkout shows it alone; English checkout shows the
 * Arabic text AND, labelled, its English translation — and records both.
 *
 * Never edit a published version in place. A wording change is a new
 * version: add it, point CURRENT at it, and leave the old entries alone,
 * because orders placed under them reference them.
 */
export type ConsentLocale = "en" | "ar";
type ConsentEntry = { en: string; ar: string; primary?: "ar" };

export const WHATSAPP_CONSENT_TEXTS = {
  /** The optional "opt-in" box (Nov 2026, before checkout-v2). */
  "checkout-v1": {
    en: "Send my order confirmation and updates to this number on WhatsApp",
    ar: "أوافق على استلام تأكيد وتحديثات طلبي على واتساب على هذا الرقم",
  },
  /**
   * The optional opt-in checkbox (WHATSAPP_CHECKOUT_CONSENT_REQUIRED off).
   * Also what a ticked box recorded on the branch where it was mandatory.
   */
  "checkout-v2": {
    en: "I agree that Percé will send my order confirmation and order-related updates by WhatsApp to the phone number above. Reply STOP at any time to stop these messages.",
    ar: "أوافق على أن ترسل Percé تأكيد طلبي والتحديثات الخاصة به عبر واتساب إلى رقم الهاتف أعلاه. يمكنك إيقاف هذه الرسائل في أي وقت بالرد بكلمة «إيقاف».",
  },
  /** First proposal of the choice's WhatsApp option (superseded by choice-ar1; never deployed). */
  "checkout-v3": {
    en: "On WhatsApp — I agree to receive messages from Percé on WhatsApp at the phone number above about this order: its confirmation and order updates. Reply STOP at any time to stop them.",
    ar: "عبر واتساب — أوافق على استلام رسائل من Percé عبر واتساب على رقم الهاتف أعلاه بخصوص هذا الطلب: تأكيده وتحديثاته. يمكنني إيقافها في أي وقت بالرد بكلمة «إيقاف».",
  },
  /**
   * PROPOSED (pending legal review), Arabic-primary: the OPTIONAL opt-in
   * checkbox (WHATSAPP_CHECKOUT_CONSENT_REQUIRED off).
   */
  "optin-ar1": {
    primary: "ar",
    ar: "أوافق على أن ترسل لي Percé رسائل عبر واتساب على رقم الهاتف أعلاه بخصوص طلبي: تأكيد الطلب وتحديثاته. يمكنني إيقاف هذه الرسائل في أي وقت بالرد بكلمة «إيقاف».",
    en: "I agree that Percé may send me WhatsApp messages at the phone number above about my order: its confirmation and order updates. I can stop these messages at any time by replying “\u2068إيقاف\u2069” or STOP.",
  },
  /**
   * PROPOSED (pending legal review), Arabic-primary: the WhatsApp option of
   * the REQUIRED confirmation-channel choice (switch on). Choosing it is the
   * shopper's explicit WhatsApp opt-in (Meta: names the business, the
   * channel, the number and the messages; says how to stop). The alternative
   * is a phone call, so it is never a condition of buying.
   */
  "choice-ar1": {
    // \u2068…\u2069 (first-strong isolate) keep the quoted Arabic word and its
    // quotation marks in order inside the English sentence.
    primary: "ar",
    ar: "عبر واتساب — أوافق على استلام رسائل من Percé عبر واتساب على رقم الهاتف أعلاه بخصوص هذا الطلب: تأكيده وتحديثاته. يمكنني إيقافها في أي وقت بالرد بكلمة «إيقاف».",
    en: "On WhatsApp — I agree to receive messages from Percé on WhatsApp at the phone number above about this order: its confirmation and order updates. I can stop them at any time by replying “\u2068إيقاف\u2069” or STOP.",
  },
} as const satisfies Record<string, ConsentEntry>;

/**
 * PROPOSED (pending legal review) — the required confirmation-channel block
 * shown for cash-on-delivery orders when WHATSAPP_CHECKOUT_CONSENT_REQUIRED
 * is on. Two separate things, kept apart on purpose:
 *   - legend + notice: a CONTRACTUAL order-processing notice — every COD
 *     order is confirmed before it ships. It is information, not consent.
 *   - whatsapp option (= WHATSAPP_CONSENT_TEXTS["checkout-v3"]): the
 *     recipient's explicit WhatsApp OPT-IN that Meta requires. Only choosing
 *     it records consent.
 *   - phone option: confirmation by phone call; no WhatsApp message at all.
 * Neither option is preselected; one must be chosen to place the order.
 */
export const CONFIRMATION_CHOICE_VERSION = "choice-ar1" as const;
/** The rest of the choice block (the WhatsApp option is WHATSAPP_CONSENT_TEXTS[CONFIRMATION_CHOICE_VERSION]). */
export const CONFIRMATION_CHOICE_TEXT = {
  en: {
    legend: "Order confirmation",
    notice: "Percé confirms every cash-on-delivery order with you before it ships. Choose how we should confirm this one:",
    phone: "By phone call — Percé will call the phone number above to confirm. No WhatsApp messages.",
    fallback: "If a WhatsApp message cannot be delivered, or we get no reply, we will call you instead.",
  },
  ar: {
    legend: "تأكيد الطلب",
    notice: "تقوم Percé بتأكيد كل طلب بالدفع عند الاستلام معك قبل شحنه. اختر طريقة تأكيد هذا الطلب:",
    phone: "بمكالمة هاتفية — ستتصل Percé برقم الهاتف أعلاه لتأكيد الطلب، دون أي رسائل واتساب.",
    fallback: "إذا تعذّر توصيل رسالة واتساب أو لم يصلنا رد، سنتصل بك هاتفيًا.",
  },
} as const satisfies Record<ConsentLocale, Record<"legend" | "notice" | "phone" | "fallback", string>>;

/** Label in front of the English translation of an Arabic-primary consent text. */
export const ENGLISH_TRANSLATION_LABEL = "English translation (the Arabic text above is the primary wording):";

export type ConfirmationChannel = "whatsapp" | "phone";

export type WhatsAppConsentVersion = keyof typeof WHATSAPP_CONSENT_TEXTS;

/** The optional checkbox's version (switch off). */
export const CURRENT_WHATSAPP_CONSENT_VERSION: WhatsAppConsentVersion = "optin-ar1";
/** The version recorded when the WhatsApp option of the required choice is picked (switch on). */
export const MANDATORY_CHOICE_CONSENT_VERSION: WhatsAppConsentVersion = CONFIRMATION_CHOICE_VERSION;

/** Versions that were the WhatsApp option of a choice with a phone alternative (never a condition of buying). */
export const CHOICE_CONSENT_VERSIONS: ReadonlySet<WhatsAppConsentVersion> = new Set<WhatsAppConsentVersion>(["checkout-v3", "choice-ar1"]);

/** The version a client that sends no version saw: the old optional box. */
export const LEGACY_WHATSAPP_CONSENT_VERSION: WhatsAppConsentVersion = "checkout-v1";

export function isWhatsAppConsentVersion(v: unknown): v is WhatsAppConsentVersion {
  return typeof v === "string" && Object.hasOwn(WHATSAPP_CONSENT_TEXTS, v);
}

export interface ConsentDisplay {
  /** The primary wording (Arabic for Arabic-primary versions). */
  primary: string;
  primaryLang: ConsentLocale;
  /** English translation, shown on English checkout for Arabic-primary versions. */
  translation: string | null;
  translationLabel: string | null;
}

/** What checkout shows next to the box / option for this version and checkout language. */
export function whatsappConsentDisplay(version: WhatsAppConsentVersion, locale: ConsentLocale): ConsentDisplay {
  const entry: ConsentEntry = WHATSAPP_CONSENT_TEXTS[version];
  const loc: ConsentLocale = locale === "ar" ? "ar" : "en";
  if (entry.primary === "ar") {
    return loc === "ar"
      ? { primary: entry.ar, primaryLang: "ar", translation: null, translationLabel: null }
      : { primary: entry.ar, primaryLang: "ar", translation: entry.en, translationLabel: ENGLISH_TRANSLATION_LABEL };
  }
  return { primary: entry[loc], primaryLang: loc, translation: null, translationLabel: null };
}

/** The exact text recorded as evidence: everything shown, in the order shown. */
export function whatsappConsentText(version: WhatsAppConsentVersion, locale: ConsentLocale): string {
  const d = whatsappConsentDisplay(version, locale);
  return d.translation ? `${d.primary}\n${d.translationLabel} ${d.translation}` : d.primary;
}

/**
 * The server's refusal when a COD order that must carry the WhatsApp tick
 * arrives without it. Current checkout recognises it (by the English part),
 * shows the box and replaces the text with its own translation. A browser
 * still running an older build shows the raw text next to its own box, so
 * the text carries both languages.
 */
const CONSENT_REQUIRED_EN =
  "Please tick the box agreeing to receive your order confirmation on WhatsApp to place a cash-on-delivery order.";
const CONSENT_REQUIRED_AR = "يرجى تحديد مربع الموافقة على استلام تأكيد طلبك عبر واتساب لإتمام الطلب بالدفع عند الاستلام.";
export const WHATSAPP_CONSENT_REQUIRED_MESSAGE = `${CONSENT_REQUIRED_EN} — ${CONSENT_REQUIRED_AR}`;

export function isWhatsAppConsentRequiredError(message: string | null | undefined): boolean {
  return typeof message === "string" && message.includes(CONSENT_REQUIRED_EN);
}
