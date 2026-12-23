/** What was dropped on the room: its files, and the names of the folders, which cannot be sent. */
export function dropped(dt: Pick<DataTransfer, "files" | "items">): {
  files: File[];
  folders: string[];
} {
  const files = [...dt.files];
  const entries = [...(dt.items ?? [])]
    .filter((item) => item.kind === "file")
    .map((item) => item.webkitGetAsEntry?.() ?? null);
  const folders = entries.filter((e) => e?.isDirectory).map((e) => e?.name ?? "");
  // A folder is also listed among the files, as an entry of its name that cannot be read. Both
  // lists are in the same order: only the place tells it from a file of the same name.
  if (files.length === entries.length)
    return { files: files.filter((_, i) => !entries[i]?.isDirectory), folders };
  // A browser that leaves the folders out of the files.
  if (files.length === entries.length - folders.length) return { files, folders };
  // Listed otherwise: by name.
  const left = [...folders];
  const kept = files.filter((f) => {
    const i = f.type === "" ? left.indexOf(f.name) : -1;
    if (i >= 0) left.splice(i, 1);
    return i < 0;
  });
  return { files: kept, folders };
}
