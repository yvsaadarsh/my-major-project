/** AI failures must not obscure the independently computed project data. */
export function AiUnavailableNotice({ configured = true }: { configured?: boolean }) {
  return <p role="status" className="text-sm text-slate-400">
    {configured
      ? "AI output is unavailable or could not be completed. No generated result is being shown. Try again later."
      : "AI is not enabled for this environment."}
    {" "}Computed project data and ordinary project tools remain available.
  </p>;
}
