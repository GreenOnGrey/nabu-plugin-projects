import "./styles.css";

export interface ChatNavContext {
  navigate: (path: string) => void;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
}

export default function ChatNav({ ctx }: { ctx: ChatNavContext }) {
  return (
    <button className="prj-nav-link" onClick={() => ctx.navigate("/plugins/projects")}>
      Проекты
    </button>
  );
}
