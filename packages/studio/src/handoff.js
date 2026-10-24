"use client";

// Hands media from one studio to another ("Animate this still", "Use as
// reference", "Swap a character"): the sender calls sendToStudio(tab, payload),
// the shell switches to that tab, and the receiving studio's useHandoff(tab, fn)
// gets the payload once. sessionStorage carries it in case the receiver mounts
// after the event (reload, slow mount).

import { useEffect, useRef } from "react";

const KEY = "studio_handoff_v1";
const EVENT = "studio:handoff";
const MAX_AGE_MS = 2 * 60 * 1000;

export function sendToStudio(tab, payload = {}) {
  if (typeof window === "undefined") return;
  const message = { tab, payload, at: Date.now() };
  try { sessionStorage.setItem(KEY, JSON.stringify(message)); } catch { /* storage blocked: the event still carries it */ }
  window.dispatchEvent(new CustomEvent(EVENT, { detail: message }));
}

/** The pending payload for `tab`, removed so it is delivered once; else null. */
export function takeHandoff(tab) {
  if (typeof window === "undefined") return null;
  try {
    const message = JSON.parse(sessionStorage.getItem(KEY) || "null");
    if (!message || message.tab !== tab) return null;
    sessionStorage.removeItem(KEY);
    return Date.now() - message.at <= MAX_AGE_MS ? message.payload : null;
  } catch {
    return null;
  }
}

/** Calls onReceive(payload) when another studio sends media to `tab`. */
export function useHandoff(tab, onReceive) {
  const handler = useRef(onReceive);
  handler.current = onReceive;
  useEffect(() => {
    const deliver = () => {
      const payload = takeHandoff(tab);
      if (payload) handler.current?.(payload);
    };
    deliver();
    const onEvent = (e) => { if (e.detail?.tab === tab) deliver(); };
    window.addEventListener(EVENT, onEvent);
    return () => window.removeEventListener(EVENT, onEvent);
  }, [tab]);
}

/** Shell side: switch tabs when a studio sends something. */
export function useHandoffNavigation(onNavigate) {
  const handler = useRef(onNavigate);
  handler.current = onNavigate;
  useEffect(() => {
    const onEvent = (e) => { if (e.detail?.tab) handler.current?.(e.detail.tab); };
    window.addEventListener(EVENT, onEvent);
    return () => window.removeEventListener(EVENT, onEvent);
  }, []);
}
