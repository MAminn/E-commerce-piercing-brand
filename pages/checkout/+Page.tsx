"use client";

import { useState, useMemo, useEffect, useRef } from "react";
import {
  useCart,
  type CartItem as ContextCartItem,
  type PromoCodeInfo,
} from "#root/lib/context/CartContext";
import { useTemplate } from "#root/frontend/contexts/TemplateContext";
import { getTemplateComponent } from "#root/components/template-system/templateConfig";
import { resolveTemplateId } from "#root/shared/config/storefront";
import { trpc } from "#root/shared/trpc/client";
import { useMinimalI18n } from "#root/lib/i18n/MinimalI18nContext";
import { CURRENT_WHATSAPP_CONSENT_VERSION, isWhatsAppConsentRequiredError } from "#root/shared/whatsapp/consent-text";
import { formatSelectedOptionValues } from "#root/shared/products/options";
import type {
  CheckoutPageModernTemplateProps,
  CheckoutCustomerInfo,
  CheckoutAddress,
  CheckoutOrderSummaryItem,
  CheckoutTotals,
} from "#root/components/template-system";
import { STORE_CURRENCY } from "#root/shared/config/branding";
import { navigate } from "vike/client/router";
import { useTracking } from "#root/frontend/contexts/TrackingContext";
import { TrackingEventName } from "#root/shared/types/pixel-tracking";
import { savePurchaseItems } from "#root/frontend/tracking/purchase-event";
import { readGa4IdentityForCheckout } from "#root/frontend/tracking/ga4-identity";
import { saveGa4PurchaseToken } from "#root/frontend/tracking/ga4-purchase-token";
import {
  buildOrderConfirmationUrl,
  saveOrderEmail,
} from "#root/pages/order-confirmation/order-email";
import { getCartSessionToken } from "#root/lib/cart-session";
import { formatMoney } from "#root/shared/pricing/format-money";
import { summaryShippingAmount } from "#root/shared/shipping/checkout-shipping";

/** Parse a Zod validation error (JSON array) into a friendly message */
function parseOrderError(error: unknown): string {
  if (error instanceof Error) {
    const msg = error.message;
    // Try to parse Zod-style array of issues
    try {
      const issues = JSON.parse(msg);
      if (Array.isArray(issues)) {
        const fieldLabels: Record<string, string> = {
          customerName: "Full Name",
          customerEmail: "Email",
          customerPhone: "Phone Number",
          shippingAddress: "Shipping Address",
          shippingCity: "City",
          shippingState: "Governorate",
          shippingPostalCode: "Postal Code",
          shippingCountry: "Country",
          buildingNumber: "Building Number",
          apartment: "Apartment",
        };
        return issues
          .map((issue: { path?: string[]; message?: string }) => {
            const field = issue.path?.[0];
            const label = field
              ? (fieldLabels[field] ?? field)
              : "Unknown field";
            return `${label}: ${issue.message ?? "Invalid value"}`;
          })
          .join("\n");
      }
    } catch {
      // Not JSON — use raw message
    }
    return msg;
  }
  return "Failed to submit order. Please try again.";
}

export default function CheckoutPage() {
  const {
    items,
    totalItems,
    subtotal,
    discount,
    total,
    promoCode,
    clearCart,
    appliedOffers,
    applyPromoCode,
    removePromoCode,
    promoCodeNotice,
    clearPromoCodeNotice,
    bundles,
    merchandiseSubtotal,
    bundleChargedValue,
    shippingLine,
    shippingMode,
    shippingDestination,
    setShippingDestination,
    isShippingQuoteLoading,
    isHydrated,
    pricesUpdating,
    refreshPrices,
  } = useCart();
  // The order summary must show what will be charged: re-read the saved
  // lines' live prices on arrival; ordering waits for it (pricesUpdating).
  useEffect(() => {
    if (isHydrated) void refreshPrices();
  }, [isHydrated, refreshPrices]);
  const { getTemplateId } = useTemplate();
  const { trackEvent } = useTracking();
  const hasTrackedCheckoutStart = useRef(false);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | undefined>(
    undefined,
  );

  // ─── Fetch available payment methods from server ──────────────────────────
  const [paymentMethods, setPaymentMethods] = useState<
    Array<{ id: string; label: string; description: string }>
  >([]);
  const [paymentMethodsLoading, setPaymentMethodsLoading] = useState(true);

  // WhatsApp consent checkbox: the server decides per mode (live: shown;
  // pilot: shown only for an allow-listed number; off/shadow: hidden), so it
  // is asked again (debounced) as the phone number changes. It also says
  // whether the tick is REQUIRED (WHATSAPP_CHECKOUT_CONSENT_REQUIRED): then the
  // template will not submit a cash-on-delivery order without it, and the
  // server refuses one. A failed lookup hides it; if the server then refuses
  // the order, the box is shown (forced, required) so the shopper can tick it
  // and resubmit, with the error in their language.
  // A synchronous throw while building the call is turned into a rejection
  // by the Promise.resolve() wrapper, never a render crash.
  const { locale, t } = useMinimalI18n();
  const [whatsAppOptInFromServer, setShowWhatsAppOptIn] = useState(false);
  const [whatsAppRequiredFromServer, setWhatsAppRequiredFromServer] = useState(false);
  const [forceWhatsAppOptIn, setForceWhatsAppOptIn] = useState(false);
  const showWhatsAppOptIn = whatsAppOptInFromServer || forceWhatsAppOptIn;
  const whatsAppConsentRequired = (whatsAppOptInFromServer && whatsAppRequiredFromServer) || forceWhatsAppOptIn;
  const [optInPhone, setOptInPhone] = useState("");
  useEffect(() => {
    let cancelled = false;
    const phone = optInPhone.trim();
    const timer = setTimeout(
      () => {
        Promise.resolve()
          .then(() => trpc.whatsappConfirmation.checkoutOptIn.query(phone ? { phone } : undefined))
          .then((r) => {
            if (!cancelled) {
              setShowWhatsAppOptIn(r?.enabled === true);
              setWhatsAppRequiredFromServer(r?.enabled === true && (r as { required?: boolean }).required === true);
            }
          })
          .catch(() => {
            if (!cancelled) setShowWhatsAppOptIn(false);
          });
      },
      phone ? 400 : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [optInPhone]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await trpc.payment.methods.query();
        if (!cancelled && res?.methods) {
          setPaymentMethods(res.methods);
        }
      } catch (err) {
        console.warn(
          "[Checkout] Could not fetch payment methods, defaulting to COD:",
          err,
        );
        // Fallback — just show COD
        if (!cancelled) {
          setPaymentMethods([
            {
              id: "cod",
              label: "Cash on Delivery",
              description: "Pay when your order is delivered",
            },
          ]);
        }
      } finally {
        if (!cancelled) setPaymentMethodsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // ─── Fire checkout_started once per cart state per session ────────────────
  // Uses sessionStorage with a cart fingerprint to avoid re-firing on refresh
  // while still firing if the user returns with a meaningfully different cart.
  useEffect(() => {
    if (hasTrackedCheckoutStart.current || (items.length === 0 && bundles.length === 0)) return;

    // Build a simple fingerprint: sorted item IDs + quantities (+ stack ids)
    const fingerprint = [
      ...items.map((item) => `${item.id}:${item.quantity}`),
      ...bundles.map((b) => `stack:${b.instanceId}`),
    ]
      .sort()
      .join(",");
    const storageKey = "tracked_checkout_started";

    try {
      if (sessionStorage.getItem(storageKey) === fingerprint) return;
    } catch {
      /* SSR or private browsing — fall through to ref guard */
    }

    hasTrackedCheckoutStart.current = true;

    try {
      sessionStorage.setItem(storageKey, fingerprint);
    } catch {
      /* best-effort */
    }

    trackEvent(TrackingEventName.CHECKOUT_STARTED, {
      ecommerce: {
        currency: STORE_CURRENCY,
        value: total,
        // Bundle children are sent as the real products they are (catalog
        // matching keeps working); the stack itself is only metadata.
        items: [
          ...items.map((item) => ({
            itemId: item.id,
            itemName: item.name,
            price: item.price,
            quantity: item.quantity,
            category: item.categoryName ?? undefined,
          })),
          ...bundles.flatMap((b) =>
            b.items.map((item) => ({
              itemId: item.productId,
              itemName: item.name,
              price: item.unitPrice,
              quantity: item.quantity,
              category: item.categoryName ?? undefined,
            })),
          ),
        ],
        coupon: promoCode?.code ?? undefined,
      },
      customProperties:
        bundles.length > 0
          ? { bundles: bundles.map((b) => ({ campaignSlug: b.campaignSlug, bundlePrice: b.bundlePrice })) }
          : undefined,
    });
  }, [items, bundles, total, promoCode, trackEvent]);

  // Convert cart items to checkout order summary items. Each stack is ONE
  // summary line at its fixed price (regular value struck through), listing
  // its pieces in the variant slot — the checkout summary is read-only, so
  // no grouped controls are needed here.
  const orderItems: CheckoutOrderSummaryItem[] = useMemo(() => {
    const stackLines: CheckoutOrderSummaryItem[] = bundles.map((b) => {
      const pieceCount = b.items.reduce((s, i) => s + i.quantity, 0);
      const pieces = b.items
        .map((i) => {
          // "Flower Stud (Gold)" — the chosen variant travels with the piece.
          const options = formatSelectedOptionValues(i.selectedOptions);
          const label = options ? `${i.name} (${options})` : i.name;
          return i.quantity > 1 ? `${label} x${i.quantity}` : label;
        })
        .join(", ");
      return {
        id: `stack:${b.instanceId}`,
        name: b.campaignTitle,
        price: b.bundlePrice,
        originalPrice: b.regularTotal > b.bundlePrice ? b.regularTotal : undefined,
        quantity: 1,
        imageUrl: b.items[0]?.imageUrl ?? undefined,
        variant: `${pieceCount} pieces: ${pieces}`,
      };
    });
    const lines = items.map((item: ContextCartItem) => ({
      id: item.id,
      name: item.name,
      price: item.price,
      originalPrice: item.originalPrice ?? undefined,
      quantity: item.quantity,
      imageUrl: item.imageUrl ?? undefined,
      variant: item.selectedOptions
        ? Object.entries(item.selectedOptions)
            .map(([key, value]) => `${key}: ${value}`)
            .join(", ") || undefined
        : undefined,
    }));
    return [...stackLines, ...lines];
  }, [items, bundles]);

  // Build totals object. The summary lines above show stacks at their fixed
  // price, so the subtotal shown here is merchandise + charged stack value
  // (bundle savings already applied) — it then reconciles line by line.
  const totals: CheckoutTotals = useMemo(() => {
    return {
      subtotal: bundles.length > 0 ? merchandiseSubtotal + bundleChargedValue : subtotal,
      discount: discount > 0 ? discount : undefined,
      // A fee waived by a set, a promo code or an offer is 0 — rendered
      // "Free" — never omitted (summaryShippingAmount). shippingStatus tells
      // the templates when to render pending / unavailable text instead.
      shipping: summaryShippingAmount(shippingLine, shippingMode),
      shippingStatus: shippingLine.status,
      shippingLoading: isShippingQuoteLoading,
      pricesUpdating,
      grandTotal: total,
      appliedOffers: appliedOffers.length > 0 ? appliedOffers : undefined,
    };
  }, [
    subtotal,
    merchandiseSubtotal,
    bundleChargedValue,
    bundles.length,
    discount,
    shippingLine,
    shippingMode,
    isShippingQuoteLoading,
    pricesUpdating,
    total,
    appliedOffers,
  ]);

  // Handle form submit
  const handleSubmit = async (
    formValues: Record<string, string>,
  ): Promise<void> => {
    setIsSubmitting(true);
    setErrorMessage(undefined);

    const selectedPaymentMethod = formValues.paymentMethod || "cod";
    const whatsAppBlockApplies = showWhatsAppOptIn && selectedPaymentMethod === "cod";
    const isOnlinePayment =
      selectedPaymentMethod === "stripe" || selectedPaymentMethod === "paymob";

    try {
      // Validate cart has items
      if (items.length === 0 && bundles.length === 0) {
        throw new Error(
          "Your bag is empty. Add a piece before placing an order.",
        );
      }

      // Stacks: identities + quantities only. `expectedBundleTotal` is the
      // price shown in the cart so the server can refuse (with a clear
      // message) if the campaign changed — it is never used for pricing.
      // Options travel as the map itself (`{ Color: "Gold" }`), never as a
      // display string: the server resolves each line against the product's
      // current option groups and re-derives the price from that.
      const optionsPayload = (selected: Record<string, string> | undefined) =>
        selected && Object.keys(selected).length > 0 ? selected : undefined;
      const bundlesPayload = bundles.map((b) => ({
        instanceId: b.instanceId,
        campaignId: b.campaignId,
        expectedBundleTotal: b.bundlePrice,
        items: b.items.map((item) => ({
          productId: item.productId,
          quantity: item.quantity,
          selectedOptions: optionsPayload(item.selectedOptions),
        })),
      }));

      // Prepare order items
      const orderItemsPayload = items.map((item) => ({
        productId: item.id,
        quantity: item.quantity,
        selectedOptions: optionsPayload(item.selectedOptions),
      }));

      // GA4 ids for the server-owned GA4 purchase: one ≤ 300 ms read, no
      // wait at all when gtag is blocked or missing, never throws — an
      // analytics problem can never hold up or fail the order.
      const ga4Identity = await readGa4IdentityForCheckout();

      // Submit order via tRPC (with paymentMethod)
      const result = await trpc.order.create.mutate({
        customerName: formValues.fullName || "",
        customerEmail: formValues.email || "",
        customerPhone: formValues.phoneNumber || "",
        shippingAddress: formValues.address || "",
        shippingCity: formValues.city || "",
        shippingState: formValues.state ?? "",
        // The canonical destination the fee was quoted for; the server
        // re-quotes from it and never reads a fee from this request.
        shippingGovernorateCode: shippingDestination,
        // Drift assertion only: what the summary showed. A different server
        // figure comes back as a 409 with the new amount, never a silent charge.
        expectedShippingFee: shippingLine.status === "quoted" ? shippingLine.fee : undefined,
        shippingPostalCode: formValues.postalCode ?? "",
        shippingCountry: formValues.country || "Egypt",
        items: orderItemsPayload,
        bundles: bundlesPayload,
        notes: formValues.notes || undefined,
        promoCodeId: promoCode?.id,
        paymentMethod: selectedPaymentMethod as "cod" | "stripe" | "paymob",
        buildingNumber: formValues.buildingNumber || undefined,
        apartment: formValues.apartment || undefined,
        // Only a visible box the shopper ticked, on a COD order, is consent.
        whatsappOptIn: whatsAppBlockApplies && formValues.whatsappOptIn === "true",
        whatsappConsentVersion: CURRENT_WHATSAPP_CONSENT_VERSION,
        whatsappConsentLocale: locale === "ar" ? "ar" : "en",
        ga4Identity,
      });

      if (!result.success) {
        throw new Error(result.error || "Failed to create order");
      }

      const orderId = result.result?.id ?? "";
      const orderTotal = result.result?.total ?? "";
      // The email is shown on the confirmation page but never put in its URL
      // (every tracker on that page reads the URL) — it stays in this tab.
      if (orderId) {
        try {
          saveOrderEmail(sessionStorage, orderId, formValues.email || "");
        } catch {
          /* best-effort */
        }
      }

      // The order's GA4 purchase capability: the confirmation page needs it
      // to ask whether this browser may send the GA4 purchase (never in a URL).
      if (orderId) {
        const local = (() => {
          try {
            return window.localStorage;
          } catch {
            return null;
          }
        })();
        const session = (() => {
          try {
            return window.sessionStorage;
          } catch {
            return null;
          }
        })();
        saveGa4PurchaseToken({ local, session }, orderId, result.result?.ga4PurchaseToken ?? null, {
          // Creation-time hint: lets the page decide safely if its decision
          // request times out (frontend/tracking/ga4-purchase-gate.ts).
          mode: result.result?.ga4PurchaseMode ?? null,
          cod: selectedPaymentMethod === "cod",
        });
      }

      // Stop any pending abandoned-cart emails for this browser session now
      // that a real order exists. Fire-and-forget by design — this must
      // never delay or block checkout. A failure here is rare and would
      // only mean a stale abandoned-cart email could still go out for an
      // order that already completed.
      if (orderId) {
        trpc.cartCapture.markConverted
          .mutate({ sessionToken: getCartSessionToken(), orderId })
          .catch(() => {});
      }

      // The persisted order lines, for the Purchase event the confirmation
      // page fires once the order verifies (frontend/tracking/purchase-event).
      if (orderId) {
        try {
          savePurchaseItems(
            sessionStorage,
            orderId,
            result.result?.items ?? [
              ...items.map((item) => ({ productId: item.id, name: item.name, quantity: item.quantity, price: item.price })),
              ...bundles.flatMap((b) =>
                b.items.map((item) => ({ productId: item.productId, name: item.name, quantity: item.quantity, price: item.unitPrice })),
              ),
            ],
          );
        } catch {
          /* best-effort — the Purchase still carries value and order id */
        }
      }

      // ─── Online payment: create payment session & redirect ──────────
      if (isOnlinePayment && orderId) {
        try {
          const origin =
            typeof window !== "undefined" ? window.location.origin : "";
          const paymentResult = await trpc.payment.createSession.mutate({
            orderId,
            paymentMethod: selectedPaymentMethod as "stripe" | "paymob",
            successUrl: buildOrderConfirmationUrl({ origin, orderId, total: orderTotal, payment: "success" }),
            cancelUrl: buildOrderConfirmationUrl({ origin, orderId, total: orderTotal, payment: "cancelled" }),
          });

          if (paymentResult.success && paymentResult.result?.paymentUrl) {
            // Do NOT clear the cart before redirecting — the user may press back.
            // Mark the order as pending-clear so the confirmation page clears it on success.
            try {
              sessionStorage.setItem(`pending_cart_clear:${orderId}`, "1");
            } catch { /* best-effort */ }
            // Redirect to payment gateway
            window.location.href = paymentResult.result.paymentUrl;
            return;
          }

          throw new Error(
            "Could not create payment session. Please try again.",
          );
        } catch (payErr) {
          console.error("[Checkout] Payment session creation failed:", payErr);
          setErrorMessage(
            "Failed to initialize payment. Your order was created — you can pay later from your order history, or contact support.",
          );
          // Still clear cart and navigate to confirmation (order exists, payment pending)
          clearCart();
          navigate(
            buildOrderConfirmationUrl({ orderId, total: orderTotal, payment: "pending" }),
          );
          return;
        }
      }

      // ─── COD flow: just navigate to confirmation ──────────────────────
      clearCart();
      navigate(buildOrderConfirmationUrl({ orderId, total: orderTotal }));
    } catch (error) {
      console.error("[Checkout] Order submission failed:", error);
      const message = parseOrderError(error);
      // The server needs the WhatsApp tick for this order: make sure the box
      // is on screen (even if the lookup failed) so it can be ticked, and say
      // so in the checkout's own language rather than the server's wording.
      if (isWhatsAppConsentRequiredError(message)) {
        setForceWhatsAppOptIn(true);
        setErrorMessage(t("checkout.whatsapp_consent_required"));
      } else {
        setErrorMessage(message);
      }
      // The server refused because its shipping figure differs from the one
      // we showed (409). Re-quote so the summary now shows the current fee
      // and the next submit asserts the right number.
      if (/shipping fee changed/i.test(message)) {
        setShippingDestination(shippingDestination);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  // Handle edit cart
  const handleEditCart = (): void => {
    navigate("/cart");
  };

  const handleApplyCoupon = async (
    code: string,
  ): Promise<{ success: boolean; message: string }> => {
    return await applyPromoCode(code);
  };

  // Get template component
  const templateId = getTemplateId("checkoutPage");
  const Template = getTemplateComponent(
    "checkoutPage",
    resolveTemplateId("checkoutPage", templateId),
  );

  if (!Template) {
    return <div>Template not found: {templateId}</div>;
  }

  const templateProps: CheckoutPageModernTemplateProps = {
    items: orderItems,
    itemCount: totalItems,
    totals,
    isSubmitting,
    errorMessage,
    onSubmit: handleSubmit,
    onEditCart: handleEditCart,
    currency: STORE_CURRENCY,
    paymentMethods,
    paymentMethodsLoading,
    onApplyCoupon: handleApplyCoupon,
    appliedCoupon: promoCode
      ? {
          code: promoCode.code,
          discountLabel:
            promoCode.discountLabel ??
            (promoCode.discountType === "percentage"
              ? `${promoCode.discountValue}% off`
              : `${formatMoney(promoCode.discountValue)} off`),
        }
      : null,
    onRemoveCoupon: removePromoCode,
    couponNotice: promoCodeNotice,
    onDismissCouponNotice: clearPromoCodeNotice,
    governorateCode: shippingDestination,
    onGovernorateChange: setShippingDestination,
    governorateRequired: shippingMode === "zones",
    showWhatsAppOptIn,
    whatsAppConsentRequired,
    onPhoneChange: setOptInPhone,
  };

  return <Template.component {...templateProps} />;
}
