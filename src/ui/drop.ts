/** What was dropped on the room: its files, and the names of the folders, which cannot be sent. */
export function dropped(dt: Pick<DataTransfer, "files" | "items">): {
  files: File[];
  folders: string[];
} {
  const folders: string[] = [];
  for (const item of dt.items ?? []) {
    const entry = item.kind === "file" ? item.webkitGetAsEntry?.() : null;
    if (entry?.isDirectory) folders.push(entry.name);
  }
  // A folder is also listed among the files, as an entry of its name that cannot be read.
  const left = [...folders];
  const files = [...dt.files].filter((f) => {
    const i = f.type === "" ? left.indexOf(f.name) : -1;
    if (i >= 0) left.splice(i, 1);
    return i < 0;
  });
  return { files, folders };
}
