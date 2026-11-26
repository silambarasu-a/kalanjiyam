import { cn } from "@/lib/utils";

const STATUS: Record<string, { label: string; tone: string }> = {
  PENDING: { label: "New", tone: "bg-amber-500/15 text-amber-800 dark:text-amber-300" },
  DUPLICATE: { label: "Possible match", tone: "bg-sky-500/15 text-sky-800 dark:text-sky-300" },
  UNPARSED: { label: "Couldn't read", tone: "bg-rose-500/15 text-rose-800 dark:text-rose-300" },
  RECORDED: { label: "Recorded", tone: "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300" },
  ALREADY_RECORDED: { label: "Already recorded", tone: "bg-violet-500/15 text-violet-800 dark:text-violet-300" },
  SKIPPED: { label: "Skipped", tone: "bg-muted text-muted-foreground" },
  IGNORED: { label: "Ignored", tone: "bg-muted text-muted-foreground" },
};

export function StatusChip({ status, deleted }: { status: string; deleted?: boolean }) {
  const s = deleted
    ? { label: "Record deleted", tone: "bg-rose-500/15 text-rose-800 dark:text-rose-300" }
    : (STATUS[status] ?? { label: status, tone: "bg-muted text-muted-foreground" });
  return (
    <span className={cn("inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold", s.tone)}>{s.label}</span>
  );
}
