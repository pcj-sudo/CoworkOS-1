/** Evaluate in the renderer: hidden controls have no native-chrome collision geometry. */
export function readNativeChromeLayout() {
  const topbar = document.querySelector(".app-topbar");
  const header = topbar.getBoundingClientRect();
  return {
    width: document.documentElement.clientWidth,
    scroll: document.documentElement.scrollWidth,
    platform: document.documentElement.dataset.desktopPlatform,
    fullscreen: document.documentElement.dataset.desktopFullscreen,
    bodyClass: document.body.className,
    paddingLeft: getComputedStyle(topbar).paddingLeft,
    buttons: [...topbar.querySelectorAll("button")].map((el) => {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        id: el.id,
        className: el.className,
        hidden: el.hidden,
        ariaHidden: el.getAttribute("aria-hidden"),
        display: style.display,
        visibility: style.visibility,
        visible: el.getClientRects().length > 0 && !["hidden", "collapse"].includes(style.visibility),
        width: r.width,
        height: r.height,
        left: r.left,
        right: r.right,
        bottom: r.bottom - header.top
      };
    })
  };
}
