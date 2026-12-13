import { defineTool } from "eve/tools";
import { writeFile } from "eve/tools/write_file";

// eve's description says "Prefer `edit_file`", but edit_file is disabled here
// (agent/tools/edit_file.ts). Same tool, without the pointer to a missing one.
export default defineTool({
  ...writeFile,
  description:
    "Write a file to the local filesystem, creating missing parent directories and overwriting any existing file at the path.",
});
