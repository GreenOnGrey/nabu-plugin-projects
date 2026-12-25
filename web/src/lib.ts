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
