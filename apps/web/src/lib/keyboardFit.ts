import { useEffect, type RefObject } from "react";

/**
 * With the phone's keyboard up, the chat fits the part of the screen still showing, so the box you
 * type in sits on the keyboard with the conversation above it. iOS doesn't shrink the page for the
 * keyboard (nor do Android's browsers by default): it slides the page up under it, which left the
 * chat sized for the whole screen with a blank band between the box and the keyboard, where the
 * hidden tab bar had been. The size and place of what's showing come from visualViewport.
 *
 * The keyboard is up while you're typing in the chat and what's showing is well short of how tall
 * it was before you started. That height is remembered rather than read again: an iPhone app on the
 * home screen (iOS 26) shrinks the page itself along with the keyboard, so comparing the page with
 * what's showing found no keyboard at all, and the chat was sized for the screen less the tab bar.
 */
export function useKeyboardFit(ref: RefObject<HTMLElement>) {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv || !window.matchMedia("(pointer: coarse)").matches) return;
    let before = Math.max(vv.height, window.innerHeight);
    const typing = () => {
      const el = ref.current;
      const at = document.activeElement;
      return Boolean(el && at instanceof HTMLElement && el.contains(at) && (at.isContentEditable || at instanceof HTMLTextAreaElement || (at instanceof HTMLInputElement && !["checkbox", "radio", "button", "file", "range"].includes(at.type))));
    };
    const fit = () => {
      const el = ref.current;
      if (!el) return;
      const inChat = typing();
      // Before typing, and after: how tall the screen is (it changes when the phone turns).
      if (!inChat) before = Math.max(vv.height, window.innerHeight);
      // Zoomed in with two fingers is a smaller view too, but not a keyboard.
      const up = inChat && vv.scale < 1.05 && Math.max(before, window.innerHeight) - vv.height > 120;
      if (up) {
        el.dataset.keyboard = "";
        el.style.setProperty("--keyboard-top", `${Math.round(vv.offsetTop)}px`);
        el.style.setProperty("--keyboard-height", `${Math.round(vv.height)}px`);
      } else if ("keyboard" in el.dataset) {
        delete el.dataset.keyboard;
        el.style.removeProperty("--keyboard-top");
        el.style.removeProperty("--keyboard-height");
      }
    };
    fit();
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    // Typing starts and stops: the keyboard's own resize can come before or after the focus moves.
    const later = () => requestAnimationFrame(fit);
    document.addEventListener("focusin", later);
    document.addEventListener("focusout", later);
    return () => {
      vv.removeEventListener("resize", fit);
      vv.removeEventListener("scroll", fit);
      document.removeEventListener("focusin", later);
      document.removeEventListener("focusout", later);
    };
  }, [ref]);
}
