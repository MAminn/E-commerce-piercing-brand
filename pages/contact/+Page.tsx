import { useState } from "react";
import { useData } from "vike-react/useData";
import { useLayoutSettings } from "#root/frontend/contexts/LayoutSettingsContext";
import { useMinimalI18n } from "#root/lib/i18n/MinimalI18nContext";
import { trpc } from "#root/shared/trpc/client";
import { hasStoreContact, resolveStoreContact } from "#root/shared/contact/store-contact";
import { HeroCarousel } from "#root/components/ui/hero-carousel";
import { Link } from "#root/components/utils/Link";
import { ArrowUpRight, Loader2 } from "lucide-react";
import { toast } from "sonner";
import type { Data } from "./+data";

export { Page };

function Page() {
  const { homepageContent } = useData<Data>();
  const layoutSettings = useLayoutSettings();
  const { t, locale, dir } = useMinimalI18n();
  const isMinimal = layoutSettings.header.navbarStyle === "minimal";

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  if (!isMinimal) {
    return (
      <div className='min-h-[60vh] flex items-center justify-center'>
        <p className='text-perce-ink-muted'>Page not found</p>
      </div>
    );
  }

  const contactBanner = homepageContent.contactBanner;
  const isAr = locale === "ar";

  const heading = isAr
    ? (contactBanner?.headingAr || contactBanner?.heading || "نود أن نسمع منك")
    : (contactBanner?.heading || "We Would Love To Hear From You");

  const description = isAr
    ? (contactBanner?.descriptionAr || contactBanner?.description || "")
    : (contactBanner?.description || "");

  const directionsUrl = contactBanner?.directionsUrl;
  // The same details the footer shows (Dashboard > Layout Settings > Footer
  // Contact Info). Each is absent when blank — no address is ever guessed.
  const contact = resolveStoreContact(layoutSettings.footer ?? {}, locale);

  const bannerSlides = (contactBanner?.slides ?? [])
    .filter((s) => s.imageUrl)
    .map((s) => ({
      imageUrl: s.imageUrl,
      mobileImageUrl: s.mobileImageUrl,
      alt: s.alt,
    }));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !email.trim() || !message.trim()) return;

    setIsSubmitting(true);
    try {
      const result = await trpc.contact.submit.mutate({
        name: name.trim(),
        email: email.trim(),
        message: message.trim(),
      });

      if (result.success) {
        toast.success(
          isAr ? "تم إرسال رسالتك بنجاح!" : "Your message has been sent successfully!",
        );
        setName("");
        setEmail("");
        setMessage("");
      } else {
        toast.error(result.error || (isAr ? "فشل إرسال الرسالة" : "Failed to send message"));
      }
    } catch {
      toast.error(isAr ? "فشل إرسال الرسالة" : "Failed to send message");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className='minimal-template' dir={dir}>
      {/* ── Banner ── */}
      {bannerSlides.length > 0 && (
        <div className='w-full'>
          <HeroCarousel slides={bannerSlides} interval={6000} className='max-h-[400px]' />
        </div>
      )}

      {/* ── Contact Section ── */}
      <div className='max-w-[1400px] mx-auto px-4 sm:px-6 lg:px-8 py-16 sm:py-24'>
        <div className='grid grid-cols-1 lg:grid-cols-2 gap-12 lg:gap-20'>
          {/* ── Left Column: Heading + Description ── */}
          <div className='flex flex-col justify-center'>
            <h1 className='text-3xl sm:text-4xl lg:text-[42px] font-medium leading-tight tracking-tight'>
              {heading}
            </h1>

            {description && (
              <p className='mt-6 text-sm sm:text-base text-perce-ink-secondary leading-relaxed max-w-md'>
                {description}
              </p>
            )}

            {directionsUrl && (
              <a
                href={directionsUrl}
                target='_blank'
                rel='noopener noreferrer'
                className='inline-flex items-center gap-1.5 mt-8 text-xs font-medium hover:opacity-70 transition-opacity'>
                {isAr ? "احصل على الاتجاهات" : "Get Directions"}
                <ArrowUpRight className='w-3.5 h-3.5' />
              </a>
            )}

            {hasStoreContact(contact) && (
              <address
                className='not-italic mt-10'
                aria-label={isAr ? "بيانات التواصل" : "Contact details"}
                data-testid='contact-details'>
                <dl className='space-y-5'>
                  {contact.email && (
                    <div>
                      <dt className='text-xs text-perce-ink-secondary'>
                        {isAr ? "البريد الإلكتروني" : "Email"}
                      </dt>
                      <dd className='mt-1'>
                        <a
                          href={contact.email.href}
                          dir='ltr'
                          className='inline-flex min-h-11 items-center text-sm underline underline-offset-2 hover:opacity-70 transition-opacity'>
                          {contact.email.display}
                        </a>
                      </dd>
                    </div>
                  )}
                  {contact.phone && (
                    <div>
                      <dt className='text-xs text-perce-ink-secondary'>
                        {isAr ? "الهاتف" : "Phone"}
                      </dt>
                      <dd className='mt-1'>
                        <a
                          href={contact.phone.href}
                          className='inline-flex min-h-11 items-center text-sm tabular-nums underline underline-offset-2 hover:opacity-70 transition-opacity'>
                          <span dir='ltr'>{contact.phone.display}</span>
                        </a>
                      </dd>
                    </div>
                  )}
                  {/* Administrative office (payment-gateway onboarding). Shown on
                      this page only; it is deliberately not part of the
                      footer contact settings. English text in every locale. */}
                  <div data-testid='contact-admin-office'>
                    <dt className='text-xs text-perce-ink-secondary'>
                      <span dir='ltr' lang='en'>Administrative Office</span>
                    </dt>
                    <dd className='mt-1 text-sm leading-relaxed'>
                      <span dir='ltr' lang='en'>
                        83 Saudi Company Buildings, Hadayek El Qobba, Cairo, Egypt.
                      </span>
                    </dd>
                    <dd className='mt-1.5 max-w-md text-xs text-perce-ink-secondary leading-relaxed'>
                      <span dir='ltr' lang='en'>
                        Percé operates exclusively online. This address is for administrative purposes only and is not a retail store or customer pickup location.
                      </span>
                    </dd>
                  </div>
                  {contact.address && (
                    <div>
                      <dt className='text-xs text-perce-ink-secondary'>
                        {isAr ? "العنوان" : "Address"}
                      </dt>
                      {/* dir=auto: an English address stays LTR inside the
                          Arabic page (and vice versa) instead of bidi-
                          reordering "12 Example St" into "Example St 12". */}
                      <dd dir='auto' className='mt-1 text-sm leading-relaxed whitespace-pre-line'>
                        {contact.address}
                      </dd>
                    </div>
                  )}
                </dl>
              </address>
            )}
          </div>

          {/* ── Right Column: Form ── */}
          <div>
            <form onSubmit={handleSubmit} className='space-y-6'>
              <div className='grid grid-cols-1 sm:grid-cols-2 gap-6'>
                <div>
                  <label htmlFor='contact-name' className='sr-only'>
                    {isAr ? "الاسم" : "Name"}
                  </label>
                  <input
                    id='contact-name'
                    name='name'
                    autoComplete='name'
                    type='text'
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={isAr ? "الاسم" : "Name"}
                    required
                    maxLength={200}
                    className='w-full border-b border-perce-line-strong bg-transparent py-3 text-sm placeholder:text-ink-2 focus:border-ink focus:outline-none transition-colors'
                    dir={dir}
                  />
                </div>
                <div>
                  {/* Every attribute a browser uses to work out what this
                      field IS — id, name, label, autocomplete — was missing,
                      here and on the footer newsletter input that shares the
                      page. Two anonymous type="email" boxes in one document
                      is the exact input to Chromium's autofill classifier
                      that makes it guess, group them, and drive its
                      preview/revert cycle over a React-controlled value it
                      never told React about: the field goes blank as you
                      type. Edge and the ChatGPT in-app browser both ship that
                      autofill on by default, which is where this was seen.
                      Naming the field is the fix; do not remove these.

                      dir is forced to ltr rather than following the locale:
                      an email address is LTR text even in Arabic, and bidi
                      reordering of "@" and "." inside an RTL box garbles what
                      the customer sees while they type. */}
                  <label htmlFor='contact-email' className='sr-only'>
                    {isAr ? "البريد الإلكتروني" : "Email"}
                  </label>
                  <input
                    id='contact-email'
                    name='email'
                    autoComplete='email'
                    inputMode='email'
                    autoCapitalize='off'
                    autoCorrect='off'
                    spellCheck={false}
                    type='email'
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder={isAr ? "البريد الإلكتروني" : "Email"}
                    required
                    maxLength={200}
                    className='w-full border-b border-perce-line-strong bg-transparent py-3 text-sm placeholder:text-ink-2 focus:border-ink focus:outline-none transition-colors'
                    dir='ltr'
                  />
                </div>
              </div>

              <div>
                <label htmlFor='contact-message' className='sr-only'>
                  {isAr ? "الرسالة" : "Message"}
                </label>
                <textarea
                  id='contact-message'
                  name='message'
                  autoComplete='off'
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  placeholder={isAr ? "الرسالة" : "Message"}
                  required
                  maxLength={5000}
                  rows={6}
                  className='w-full border-b border-perce-line-strong bg-transparent py-3 text-sm placeholder:text-ink-2 focus:border-ink focus:outline-none transition-colors resize-none'
                  dir={dir}
                />
              </div>

              <div>
                <button
                  type='submit'
                  disabled={isSubmitting}
                  className='inline-flex items-center justify-center gap-2 border border-ink bg-transparent px-8 py-3 text-xs font-medium hover:bg-ink hover:text-bg transition-colors disabled:opacity-50 disabled:cursor-not-allowed'>
                  {isSubmitting && <Loader2 className='w-3.5 h-3.5 animate-spin' />}
                  {isSubmitting
                    ? (isAr ? "جاري الإرسال..." : "Sending...")
                    : (isAr ? "إرسال" : "Submit")
                  }
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
}
