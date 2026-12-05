"use client";

import { useEffect, useRef } from "react";

/**
 * Android back gesture / button closes the open pop-up instead of leaving the page.
 *
 * In the Android app (a Trusted Web Activity) and in mobile Chrome, "back" is history.back(). Without
 * this, back while a dialog or drawer is open navigates away underneath it and loses what was typed.
 * While a pop-up is open we push one same-URL history entry; back pops that entry and closes the
 * pop-up. Closing it any other way (Cancel, Save, overlay tap) removes the entry again.
 *
 * The pushed entry copies the current history.state, so the Next.js router sees its own state on
 * popstate and stays on the same page (a state without its marker would make it reload the page).
 * Only the topmost open pop-up reacts, so back inside a confirm dialog over a form closes just the
 * confirm dialog. Desktop pointers are left alone: there back keeps its usual browser meaning.
 */

const KEY = "__keelPopup";
const stack: string[] = [];
const closers = new Map<string, () => void>();
let listening = false;
let seq = 0;

function onPopState() {
  const here = (window.history.state as Record<string, unknown> | null)?.[KEY];
  // An entry left behind by a pop-up that closed because the app navigated away: step over it, so
  // back never needs a second press to leave a page.
  if (typeof here === "string" && !stack.includes(here)) {
    window.history.back();
    return;
  }
  const top = stack[stack.length - 1];
  if (top === undefined) return;
  // Back from our entry lands on the entry below it; if that is still ours (an outer pop-up), the
  // outer one stays open.
  if (here === top) return;
  stack.pop();
  closers.get(top)?.();
  closers.delete(top);
}

function enabled(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(pointer: coarse), (display-mode: standalone)").matches;
}

export function useBackToClose(open: boolean, close: () => void): void {
  const closeRef = useRef(close);
  useEffect(() => {
    closeRef.current = close;
  }, [close]);

  useEffect(() => {
    if (!open || !enabled()) return;
    // Unique across page loads: an entry from before a reload must never match a new pop-up.
    const id = `${Date.now().toString(36)}-${++seq}`;
    stack.push(id);
    closers.set(id, () => closeRef.current());
    if (!listening) {
      window.addEventListener("popstate", onPopState);
      listening = true;
    }
    const state = (window.history.state as Record<string, unknown> | null) ?? {};
    const current = state[KEY];
    if (typeof current === "string" && !stack.includes(current)) {
      // One pop-up hands over to another in the same click (drawer -> search): reuse the entry the
      // closing one is about to drop instead of stacking a second one.
      window.history.replaceState({ ...state, [KEY]: id }, "", window.location.href);
    } else {
      window.history.pushState({ ...state, [KEY]: id }, "", window.location.href);
    }

    return () => {
      closers.delete(id);
      const at = stack.indexOf(id);
      if (at === -1) return; // already closed by back
      stack.splice(at, 1);
      // Closed in-page: drop our entry, but only while it is still the current one. If the pop-up
      // closed because the app navigated (Save -> open the new record), going back would undo that.
      // Deferred a tick so a pop-up opening in the same commit can take the entry over (see above).
      setTimeout(() => {
        if ((window.history.state as Record<string, unknown> | null)?.[KEY] === id) window.history.back();
      }, 0);
    };
  }, [open]);
}
