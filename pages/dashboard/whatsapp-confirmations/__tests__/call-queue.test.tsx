// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

/**
 * The "Call to confirm" queue on the WhatsApp Confirmations dashboard (T2):
 * prominent card, one row per task with order number, customer, a tel: link
 * with the phone number and the order's current status; outcome buttons that
 * only resolve the TASK (resolveReview) — no order mutation is ever called.
 */
const overview = vi.fn();
const confirmations = vi.fn();
const reviewItems = vi.fn();
const callQueue = vi.fn();
const resolveReview = vi.fn();
const orderMutations = vi.fn();
vi.mock("#root/shared/trpc/client", () => ({
  trpc: {
    whatsappConfirmation: {
      overview: { query: () => overview() },
      confirmations: { query: (i: unknown) => confirmations(i) },
      reviewItems: { query: (i: unknown) => reviewItems(i) },
      callQueue: { query: (i: unknown) => callQueue(i) },
      resolveReview: { mutate: (i: unknown) => resolveReview(i) },
      setPaused: { mutate: async () => ({}) },
      simulateReply: { mutate: async () => ({ result: "x" }) },
    },
    // Any order mutation would be a bug: the queue never changes an order.
    order: new Proxy({}, { get: (_t, k) => ({ mutate: (...a: unknown[]) => orderMutations(k, ...a) }) }),
  },
}));
vi.mock("sonner", () => ({ toast: { success: () => {}, error: () => {} } }));

import WhatsAppConfirmationsPage, { CALL_OUTCOMES, REVIEW_LABELS, telHref } from "../WhatsAppConfirmationsPage";

const task = (over: Record<string, unknown> = {}) => ({
  id: "11111111-1111-4111-8111-111111111111",
  orderId: "22222222-2222-4222-8222-222222222222",
  status: "open",
  assignedTo: null,
  note: null,
  createdAt: new Date("2026-11-28T10:00:00Z"),
  resolvedAt: null,
  resolvedBy: null,
  orderNumber: 10450,
  customerName: "منى اختبار",
  customerPhone: "01009990002",
  orderStatus: "pending",
  orderArchivedAt: null,
  total: "270.00",
  orderCreatedAt: new Date("2026-11-28T09:59:00Z"),
  ...over,
});

beforeEach(() => {
  overview.mockResolvedValue({ mode: "live", requestedMode: "live", problems: [], paused: false, dailySendCap: 200, sentToday: 3, byState: {}, openReview: { failed_send: 1 }, callToConfirm: 1 });
  confirmations.mockResolvedValue([]);
  reviewItems.mockResolvedValue([]);
  callQueue.mockResolvedValue([task()]);
  resolveReview.mockReset();
  resolveReview.mockResolvedValue({ updated: 1 });
  orderMutations.mockReset();
});
afterEach(cleanup);

describe("dashboard — Call to confirm queue", () => {
  it("shows a prominent card with order number, customer, a tel: link and the current order status", async () => {
    render(<WhatsAppConfirmationsPage />);
    const card = await screen.findByTestId("call-queue");
    expect(within(card).getByText(/Call to confirm/)).toBeTruthy();
    const row = await within(card).findByTestId("call-task");
    expect(within(row).getByText("#10450")).toBeTruthy();
    expect(within(row).getByText("منى اختبار")).toBeTruthy();
    const tel = within(row).getByRole("link", { name: "01009990002" });
    expect(tel.getAttribute("href")).toBe("tel:01009990002");
    expect(within(row).getByText("pending")).toBeTruthy();
    expect(within(row).getByText("Open")).toBeTruthy();
    expect(REVIEW_LABELS.call_to_confirm).toBe("Call to confirm");
    // Its own count, separate from "Needs action".
    expect(screen.getAllByText("Call to confirm").length).toBeGreaterThan(0);
  });

  it("outcome buttons resolve only the task (with the outcome as the note); no order mutation", async () => {
    render(<WhatsAppConfirmationsPage />);
    const row = await screen.findByTestId("call-task");
    fireEvent.change(within(row).getByPlaceholderText("Note (optional)"), { target: { value: "spoke to Mona" } });
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: "Confirmed by phone" }));
    });
    await waitFor(() => expect(resolveReview).toHaveBeenCalledTimes(1));
    expect(resolveReview.mock.calls[0]?.[0]).toEqual({
      id: task().id,
      status: "done",
      note: `${CALL_OUTCOMES[0].note} — spoke to Mona`,
    });
    await act(async () => {
      fireEvent.click(within(await screen.findByTestId("call-task")).getByRole("button", { name: "No answer — try later" }));
    });
    await waitFor(() => expect(resolveReview).toHaveBeenCalledTimes(2));
    expect(resolveReview.mock.calls[1]?.[0]).toMatchObject({ status: "in_progress", note: expect.stringMatching(/^No answer/) });
    expect(orderMutations).not.toHaveBeenCalled();
  });

  it("an archived order shows as archived; a taken task shows who took it", async () => {
    callQueue.mockResolvedValue([task({ status: "in_progress", assignedTo: "staff@test", note: "No answer", orderArchivedAt: new Date() })]);
    render(<WhatsAppConfirmationsPage />);
    const row = await screen.findByTestId("call-task");
    expect(within(row).getByText("archived")).toBeTruthy();
    expect(within(row).getByText(/Taken by staff@test/)).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "Take" })).toBeNull();
  });

  it("no task → no card at all (checkout offers no phone option)", async () => {
    callQueue.mockResolvedValue([]);
    render(<WhatsAppConfirmationsPage />);
    expect((await screen.findAllByText("Needs action")).length).toBeGreaterThan(0);
    expect(screen.queryByTestId("call-queue")).toBeNull();
    expect(screen.queryByText("Call to confirm")).toBeNull();
  });

  it("tel: link keeps + and digits only", () => {
    expect(telHref("+20 100 999 0002")).toBe("tel:+201009990002");
    expect(telHref("0100-999-0002")).toBe("tel:01009990002");
  });
});
