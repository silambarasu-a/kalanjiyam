"use client";

/**
 * The bot's "📝 Fill in" Mini App: the shared bank-alert form, opened
 * inside Telegram. There is no login here — every request carries
 * Telegram's signed launch data (initData), which the API checks against
 * the bot token.
 */
import Script from "next/script";
import { Suspense, useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { AlertRecordForm } from "@/components/bank-alerts/alert-record-form";

type TgWebApp = {
  initData: string;
  ready(): void;
  expand(): void;
  close(): void;
};
declare global {
  interface Window {
    Telegram?: { WebApp?: TgWebApp };
  }
}

const INIT_KEY = "kalanjiyam:tg-init-data";

/** Telegram passes the launch data in the URL hash; its script exposes it too. */
function readInitData(): string {
  const fromScript = window.Telegram?.WebApp?.initData;
  if (fromScript) return fromScript;
  const fromHash = new URLSearchParams(window.location.hash.slice(1)).get("tgWebAppData");
  if (fromHash) {
    sessionStorage.setItem(INIT_KEY, fromHash);
    return fromHash;
  }
  return sessionStorage.getItem(INIT_KEY) ?? "";
}

function closeTelegram() {
  window.Telegram?.WebApp?.close();
}

function TelegramForm() {
  const id = useSearchParams().get("id") ?? "";
  const [initData, setInitData] = useState<string | null>(null);

  useEffect(() => {
    window.Telegram?.WebApp?.ready();
    window.Telegram?.WebApp?.expand();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initData only exists in the browser
    setInitData(readInitData());
  }, []);

  const request = useCallback(
    (method: "GET" | "POST", body?: unknown, query?: string) =>
      fetch(`/api/tg/alerts/${id}${query ?? ""}`, {
        method,
        headers: {
          "x-telegram-init-data": initData ?? "",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
    [id, initData],
  );

  if (initData === null) return <p className="p-6 text-center text-sm text-muted-foreground">Loading…</p>;
  if (!initData) {
    return (
      <p className="p-6 text-center text-sm text-muted-foreground">
        Open this from the bot&apos;s 📝 Fill in button in Telegram.
      </p>
    );
  }
  return (
    <AlertRecordForm
      alertId={id}
      request={request}
      onDone={() => setTimeout(closeTelegram, 900)}
      onClose={closeTelegram}
    />
  );
}

export default function TelegramAlertPage() {
  return (
    <>
      <Script
        src="https://telegram.org/js/telegram-web-app.js"
        strategy="afterInteractive"
        onLoad={() => {
          window.Telegram?.WebApp?.ready();
          window.Telegram?.WebApp?.expand();
        }}
      />
      <Suspense fallback={<p className="p-6 text-center text-sm text-muted-foreground">Loading…</p>}>
        <TelegramForm />
      </Suspense>
    </>
  );
}
