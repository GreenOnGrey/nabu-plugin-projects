export interface Project {
  id: string;
  name: string;
  instructions?: string | null;
  lastActivityAt: string;
  instructionsSet?: boolean;
}

export function projectTitle(project: Pick<Project, "name">): string {
  const name = project.name.trim();
  return name || "Без названия";
}

export function projectsPath(projectId: string): string {
  return `/plugins/projects/${projectId}`;
}

const TIME_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["week", 7 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
  ["second", 1],
];

export function relativeTime(iso: string | null | undefined, locale: string, now: Date = new Date()): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  const diff = (date.getTime() - now.getTime()) / 1000;
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  for (const [unit, secs] of TIME_UNITS) {
    if (Math.abs(diff) >= secs || unit === "second") {
      return rtf.format(Math.round(diff / secs), unit);
    }
  }
  return rtf.format(0, "second");
}
