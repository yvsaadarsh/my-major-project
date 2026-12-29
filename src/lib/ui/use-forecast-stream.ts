"use client";

import { useEffect, useState } from "react";

/**
 * Lifecycle of the trajectory forecast.
 *
 * `insufficient` is distinct from `unconfigured`: the project is real but too young or
 * too small to forecast. `unconfigured` covers only the not-configured (501) case.
 * Other failures are visible and can be retried with Refresh.
 */
export type ForecastState = "loading" | "streaming" | "done" | "insufficient" | "unconfigured" | "unavailable";

/**
 * Stream the trajectory forecast for one project.
 *
 * Fully independent of any other request the page runs — the deterministic
 * analysis and the AI brief both stream in parallel, and none of the three can
 * block or fail another. `refreshToken` is a bump counter: change it (from a
 * Refresh button, for example) to re-open the stream.
 *
 * Response shape: a `text/plain` token stream on success; a small JSON body
 * (`{ insufficient: true }`) when the project has too little history to
 * project from; 501 reports an unconfigured feature; other failures become `unavailable`.
 */
export function useForecastStream(projectId: string | undefined, refreshToken = 0) {
  const [forecast, setForecast] = useState("");
  const [state, setState] = useState<ForecastState>("loading");

  useEffect(() => {
    if (!projectId) {
      return;
    }

    const controller = new AbortController();

    void (async () => {
      // Inside the async body rather than the effect body: a synchronous
      // setState in an effect trips react-hooks/set-state-in-effect.
      setForecast("");
      setState("loading");

      try {
        const response = await fetch(
          `/api/v1/intelligence/projects/${projectId}/forecast`,
          { cache: "no-store", credentials: "include", signal: controller.signal },
        );

        // Keep all unavailable states visible; no automatic retries.
        if (controller.signal.aborted) return;
        if (!response.ok || !response.body) {
          setState(response.status === 501 ? "unconfigured" : "unavailable");
          return;
        }

        // A JSON body is the "not enough history" signal, never a stream.
        if ((response.headers.get("content-type") ?? "").includes("application/json")) {
          const payload = (await response.json().catch(() => null)) as
            | { insufficient?: boolean }
            | null;
          setState(payload?.insufficient ? "insufficient" : "unavailable");
          return;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let accumulated = "";

        setState("streaming");

        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (controller.signal.aborted) return;
          // `stream: true` so a multi-byte character split across two chunks is
          // not decoded into a replacement character.
          accumulated += decoder.decode(value, { stream: true });
          setForecast(accumulated);
        }

        if (controller.signal.aborted) return;
        accumulated += decoder.decode();
        setForecast(accumulated);
        setState(accumulated.trim().length > 0 ? "done" : "unavailable");
      } catch {
        // Includes the abort below, where the component no longer exists and the
        // state setter is a no-op.
        if (!controller.signal.aborted) { setForecast(""); setState("unavailable"); }
      }
    })();

    return () => controller.abort();
  }, [projectId, refreshToken]);

  return { forecast, state };
}
