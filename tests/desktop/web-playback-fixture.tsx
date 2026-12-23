import { createRoot } from "react-dom/client";
import App from "../../frontend/web/client/App";

export function mount() {
  const container = document.createElement("div");
  document.body.replaceChildren(container);
  createRoot(container).render(<App />);
}
