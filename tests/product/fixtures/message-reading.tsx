import { createRoot } from "react-dom/client";
import "../../../apps/web/src/styles.css";
import { MessageBody } from "../../../apps/web/src/components/MessageBody.tsx";

const node = document.getElementById("root")!;
createRoot(node).render(<div className="msg-agent-body"><MessageBody body={node.dataset.markdown ?? ""} /></div>);
