if ("serviceWorker" in navigator)
  navigator.serviceWorker.register("/mobile/sw.js", { scope: "/" }).catch(() => {});

// A single optional DOM integration point, outside the upstream source tree.
// Follow the existing trigger's styling and let the header allocate space.
// The desktop app's remote window uses loopback; there it switches computers.
const desktop = location.hostname === "127.0.0.1";
const [href, label, glyph] = desktop
  ? ["/mobile/computers", "Trocar de computador", "devices"]
  : ["/mobile", "Notificações no celular", "bell"];
const link = document.createElement("a");
link.href = href;
link.setAttribute("aria-label", label);
link.title = label;
link.dataset.synaraMobile = "settings";
link.innerHTML = `<span data-slot="central-icon" aria-hidden="true" style="display:inline-block;width:16px;height:16px;background:currentColor;mask:url(/central-icons-reversed/${glyph}.svg) center/contain no-repeat;-webkit-mask:url(/central-icons-reversed/${glyph}.svg) center/contain no-repeat"></span>`;
let scheduled = false;
function attach() {
  scheduled = false;
  if (link.isConnected) return;
  const trigger = document.querySelector('[data-slot="sidebar-trigger"]');
  if (!trigger?.parentElement) return;
  link.className = trigger.className;
  trigger.after(link);
}
const observer = new MutationObserver(() => {
  if (!link.isConnected && !scheduled) {
    scheduled = true;
    requestAnimationFrame(attach);
  }
});
observer.observe(document.body, { childList: true, subtree: true });
attach();
