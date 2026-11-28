import { type ConsentLocale, type WhatsAppConsentVersion, whatsappConsentDisplay } from "#root/shared/whatsapp/consent-text";

/**
 * The WhatsApp consent wording next to a checkbox or radio (inside its
 * <label>, so the whole text is the control's accessible name).
 *
 * Arabic-primary versions: the Arabic text comes first, marked lang="ar"
 * dir="rtl" so it reads and renders right-to-left even on the English page;
 * on English checkout the labelled English translation follows (lang="en").
 * On Arabic checkout only the Arabic text is shown. The words are exactly
 * what the server records as evidence (whatsappConsentText).
 */
export function WhatsAppConsentWording({ version, locale }: { version: WhatsAppConsentVersion; locale: string }) {
  const d = whatsappConsentDisplay(version, (locale === "ar" ? "ar" : "en") as ConsentLocale);
  return (
    <span className='block' data-testid='whatsapp-consent-wording'>
      <span className='block' lang={d.primaryLang} dir={d.primaryLang === "ar" ? "rtl" : "ltr"} data-consent-primary=''>
        {d.primary}
      </span>
      {d.translation && (
        <span className='mt-1 block text-[0.92em] opacity-80' lang='en' dir='ltr' data-consent-translation=''>
          <span className='font-medium'>{d.translationLabel}</span> {d.translation}
        </span>
      )}
    </span>
  );
}
