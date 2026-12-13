// eve 1.0 gives every agent an edit_file tool. The bot never edits sandbox files,
// and every tool costs prompt tokens on each turn (Qwen reprocesses them), so it's off.
import { disableTool } from "eve/tools";

export default disableTool();
