"use client";

import { useEffect, useRef, useState } from "react";
import { getNotificationPermission, prepareNotifications, requestNotificationPermission } from "@/lib/audio";
import { useStoredValue } from "@/lib/hooks/useStoredValue";
import { trace } from "@/lib/trace";

// "asked" once they tapped Turn on (whatever they answered), "later" for Not now
const ASK_KEY = "pikoo:notify-ask";
// Don't flash it when someone starts and pauses right away
const SHOW_AFTER_MS = 1500;

interface NotifyAskProps {
  /** A focus block is running and this person is in it */
  active: boolean;
  /** Which page asked, for the usage trace of the answer */
  where: string;
  className?: string;
}

// One line under the timer while focus runs: "Get a notification when this session
// ends?" It's the moment people are about to look away, unlike tips, which only show
// in breaks. Shown until they answer, and only where the browser can show
// notifications and hasn't been asked yet. The browser's own prompt only opens when
// they tap Turn on.
export function NotifyAsk({ active, where, className = "" }: NotifyAskProps) {
  const [answered, setAnswered] = useStoredValue(ASK_KEY);
  // Read on every render, so turning notifications on elsewhere (the room's settings)
  // hides this too. "unsupported" on the server; nothing renders before `ready`, so
  // no hydration mismatch.
  const permission = getNotificationPermission();
  const [ready, setReady] = useState(false);
  const traced = useRef(false);

  useEffect(() => {
    prepareNotifications();
  }, []);

  const wanted = active && permission === "default" && !answered;

  useEffect(() => {
    if (!wanted) return;
    const t = setTimeout(() => setReady(true), SHOW_AFTER_MS);
    return () => {
      clearTimeout(t);
      setReady(false);
    };
  }, [wanted]);

  const show = wanted && ready;

  useEffect(() => {
    if (show && !traced.current) {
      traced.current = true;
      trace("tip", { id: "notify_ask", act: "shown" });
    }
  }, [show]);

  if (!show) return null;

  const turnOn = async () => {
    trace("tip", { id: "notify_ask", act: "click" });
    setAnswered("asked");
    await requestNotificationPermission(where);
  };
  const later = () => {
    trace("tip", { id: "notify_ask", act: "later" });
    setAnswered("later");
  };

  return (
    <div role="note" className={`flex justify-center animate-fade-in ${className}`}>
      <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-2 rounded-2xl sm:rounded-full bg-white/5 border border-white/10 px-4 py-2 text-sm text-white/75">
        <span className="text-center text-balance">
          <span aria-hidden>🔔 </span>Get a notification when this session ends?
        </span>
        <span className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void turnOn()}
            className="h-8 px-3 rounded-full bg-white/15 hover:bg-white/25 text-white text-[13px] font-medium transition-colors"
          >
            Turn on
          </button>
          <button
            type="button"
            onClick={later}
            className="h-8 px-2.5 rounded-full text-white/50 hover:text-white/80 text-[13px] transition-colors"
          >
            Not now
          </button>
        </span>
      </div>
    </div>
  );
}
