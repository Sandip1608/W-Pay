/*
 * W-Pay embeddable button. Drop this next to an invoice id you created with your API key:
 *
 *   <script src="https://YOUR-W-PAY-HOST/embed.js" data-invoice="INVOICE_ID" data-label="Pay with Stellar"></script>
 *
 * It renders a button that opens the hosted checkout in a small window, and fires
 *   window.addEventListener("wpay:paid", (e) => e.detail.invoice)
 * on your page as soon as the payment is seen on the network (also "wpay:expired").
 * Treat the event as a UI hint only: fulfil orders from the signed webhook, never from the browser.
 */
(() => {
  const script = document.currentScript;
  if (!script) return;
  const invoiceId = script.dataset.invoice;
  const base = new URL(script.src).origin;
  if (!invoiceId) return console.error("[w-pay] data-invoice is required");

  const button = document.createElement("button");
  button.type = "button";
  button.textContent = script.dataset.label || "Pay with Stellar";
  button.style.cssText =
    "font:600 15px system-ui,sans-serif;padding:10px 18px;border-radius:8px;border:0;background:#3b2fd6;color:#fff;cursor:pointer";
  script.insertAdjacentElement("afterend", button);

  let timer;
  let done = false;
  const emit = (name, invoice) => window.dispatchEvent(new CustomEvent(name, { detail: { invoice } }));
  const check = async () => {
    try {
      const res = await fetch(`${base}/api/public/invoices/${encodeURIComponent(invoiceId)}`);
      if (!res.ok) return;
      const invoice = await res.json();
      const paid = invoice.status === "PAID" || invoice.status === "OVERPAID";
      if (paid || invoice.expired) {
        done = true;
        clearInterval(timer);
        button.disabled = true;
        button.textContent = paid ? "Paid ✓" : "Expired";
        button.style.background = paid ? "#0f7a4d" : "#6a6d76";
        emit(paid ? "wpay:paid" : "wpay:expired", invoice);
      }
    } catch {
      /* offline: try again on the next tick */
    }
  };

  button.addEventListener("click", () => {
    const w = 460;
    const h = 780;
    const features = `width=${w},height=${h},left=${Math.max(0, (screen.width - w) / 2)},top=${Math.max(0, (screen.height - h) / 2)}`;
    // A blocked popup falls back to a normal navigation.
    if (!window.open(`${base}/pay/${encodeURIComponent(invoiceId)}`, "wpay-checkout", features)) location.href = `${base}/pay/${encodeURIComponent(invoiceId)}`;
    if (!done && !timer) timer = setInterval(check, 2500);
  });
  check();
})();
