import { describe, expect, test } from "bun:test";
import { dropped } from "./drop";

const item = (name: string, isDirectory: boolean) => ({
  kind: "file",
  webkitGetAsEntry: () => ({ name, isDirectory }),
});

const drop = (files: File[], items: unknown[]) =>
  dropped({ files, items } as unknown as Pick<DataTransfer, "files" | "items">);

describe("dropped", () => {
  test("a folder among the files is told apart", () => {
    const photo = new File(["x"], "photo.jpg", { type: "image/jpeg" });
    const res = drop(
      [photo, new File([], "Holiday")],
      [item("photo.jpg", false), item("Holiday", true)],
    );
    expect(res.files).toEqual([photo]);
    expect(res.folders).toEqual(["Holiday"]);
  });

  test("a file without an extension, or named like the folder, still goes", () => {
    const readme = new File(["x"], "README");
    expect(drop([readme], [item("README", false)]).files).toEqual([readme]);
    const both = drop(
      [new File(["a"], "x"), new File([], "x")],
      [item("x", false), item("x", true)],
    );
    expect(both.files.length).toBe(1);
  });
});
