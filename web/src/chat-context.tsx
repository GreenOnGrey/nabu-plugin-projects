export default function ChatContext({ projectName }: { projectName?: string }) {
  if (!projectName) return null;
  return <span className="prj-context">{projectName}</span>;
}
