/*
 * Shared behaviour for W-Pay's own pages:
 *  - the top navigation (left out where <body data-nav="off">, e.g. the checkout a payer sees);
 *  - window.wpayToast(text, kind): a short message near the corner, announced to screen readers.
 * Links to demo pages the server has switched off are hidden, using /api/config.
 */
(() => {
  const LINKS = [
    { href: "/", label: "Dashboard", match: (p) => p === "/" },
    { href: "/market/", label: "Marketplace", match: (p) => p.startsWith("/market"), flag: "demoStore" },
    { href: "/store/", label: "Shop", match: (p) => p.startsWith("/store"), flag: "demoStore" },
    { href: "/lab", label: "Operator gone", match: (p) => p.startsWith("/lab"), flag: "demoLab" },
    { href: "/paywall.html", label: "Pay per request", match: (p) => p.startsWith("/paywall") },
    { href: "/wallets", label: "Wallets", match: (p) => p.startsWith("/wallets") },
    { href: "/solvency", label: "Solvency", match: (p) => p.startsWith("/solvency") },
  ];
  const el = (tag, props = {}, ...kids) => {
    const n = Object.assign(document.createElement(tag), props);
    n.append(...kids.filter((k) => k !== null && k !== undefined));
    return n;
  };

  const toasts = el("div", { className: "wp-toasts" });
  toasts.setAttribute("role", "status");
  toasts.setAttribute("aria-live", "polite");
  window.wpayToast = (text, kind = "") => {
    if (!text) return;
    if (!toasts.isConnected) document.body.append(toasts);
    const close = el("button", { type: "button", textContent: "×" });
    close.setAttribute("aria-label", "Dismiss");
    const t = el("div", { className: `wp-toast ${kind}` }, el("span", { textContent: text }), close);
    const remove = () => {
      t.classList.add("out");
      setTimeout(() => t.remove(), 200);
    };
    close.addEventListener("click", remove);
    toasts.append(t);
    while (toasts.children.length > 3) toasts.firstElementChild?.remove();
    setTimeout(remove, kind === "err" ? 8000 : 4500);
  };

  const start = () => {
    if (document.body.dataset.nav === "off") return;
    const path = location.pathname;
    const links = LINKS.map((l) => {
      const a = el("a", { href: l.href, textContent: l.label });
      if (l.match(path)) a.setAttribute("aria-current", "page");
      if (l.flag) a.dataset.flag = l.flag;
      return a;
    });
    const net = el("span", { className: "wp-net", textContent: "testnet", title: "Stellar network" });
    const nav = el(
      "nav",
      { className: "wp-nav" },
      el(
        "div",
        { className: "wp-nav-inner" },
        el("a", { className: "wp-brand", href: "/" }, el("span", { textContent: "W" }), "-Pay"),
        el("div", { className: "wp-links" }, ...links),
        net,
      ),
    );
    nav.setAttribute("aria-label", "W-Pay");
    document.body.prepend(nav);
    fetch("/api/config")
      .then((r) => r.json())
      .then((c) => {
        net.textContent = c.networkName || "testnet";
        for (const a of links) if (a.dataset.flag && c[a.dataset.flag] === false) a.hidden = true;
      })
      .catch(() => {});
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
